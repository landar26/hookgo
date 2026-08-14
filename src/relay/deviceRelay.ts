import { DurableObject } from "cloudflare:workers";
import {
	DEVICE_REQUESTS_PER_DAY,
	USAGE_RETENTION_MONTHS,
	planLimits,
} from "../plans";
import {
	appToCloudSchema,
	PROTOCOL_VERSION,
	type DispatchOutcome,
	type DispatchPayload,
	type MissedEntry,
	type RelayHello,
	type WebhookRequestMessage,
} from "./protocol";

const FLUSH_INTERVAL_MS = 60_000;

interface SocketAttachment {
	device_id: string;
	connected_at: number;
	app_version?: string;
}

interface Pending {
	resolve: (outcome: DispatchOutcome) => void;
	socket: WebSocket;
	startedAt: number;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * One instance per device (`idFromName(device_id)`), so a Mac holds a single
 * WebSocket no matter how many endpoints it owns, and quota naturally lives at
 * the device level.
 *
 * Why the counters live here rather than in KV as PRD 18.2 suggested: PRD 16.6
 * requires the free tier's 500/month to be a *hard* ceiling ("超了就 429，不做
 * 友好地暂时放行"). KV is eventually consistent and cannot deliver that. A
 * SQLite-backed Durable Object can, and it is already on the request path, so
 * it costs no extra hop. D1 is written only in batches from `alarm()`, keeping
 * the hot path free of database writes.
 */
export class DeviceRelay extends DurableObject<Env> {
	private sql: SqlStorage;
	/**
	 * In-flight webhooks awaiting a reply from the App. Deliberately in memory:
	 * an in-flight `fetch()` keeps this object from being evicted, so entries
	 * only need to outlive a single request.
	 */
	private pending = new Map<string, Pending>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;

		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS counters (
				key TEXT PRIMARY KEY,
				value INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS missed (
				endpoint_id TEXT PRIMARY KEY,
				count INTEGER NOT NULL DEFAULT 0,
				since INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS dirty (
				endpoint_id TEXT PRIMARY KEY,
				count INTEGER NOT NULL DEFAULT 0,
				last_request_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
		`);
	}

	// ------------------------------------------------------------------- routing

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		switch (url.pathname) {
			case "/connect":
				return this.handleConnect(request, url);
			case "/dispatch":
				return this.handleDispatch(request);
			case "/stats":
				return Response.json(this.stats());
			default:
				return new Response("not found", { status: 404 });
		}
	}

	// ---------------------------------------------------------------- WebSocket

	private handleConnect(request: Request, url: URL): Response {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			return new Response("expected websocket upgrade", { status: 426 });
		}

		const deviceId = url.searchParams.get("device_id") ?? this.deviceId() ?? "";
		const plan = url.searchParams.get("plan") ?? undefined;
		const appVersion = url.searchParams.get("app_version") ?? undefined;
		this.setMeta("device_id", deviceId);
		if (plan) this.setMeta("plan", plan);

		const { 0: client, 1: server } = new WebSocketPair();

		// Hibernation API, not server.accept(): idle connections must not bill
		// duration (PRD 16.7 — "启用 Hibernation 后，空闲连接几乎零成本").
		this.ctx.acceptWebSocket(server);

		const attachment: SocketAttachment = {
			device_id: deviceId,
			connected_at: Date.now(),
			app_version: appVersion,
		};
		server.serializeAttachment(attachment);

		// Keepalives are answered by the runtime without waking this object.
		this.ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);

		// Retire any earlier socket for this device (App relaunched before the old
		// connection was reaped). Do this before the hello so the App cannot
		// receive a hello on a socket we are about to close.
		for (const other of this.ctx.getWebSockets()) {
			if (other === server) continue;
			try {
				other.close(1000, "replaced by newer connection");
			} catch {
				// already closing
			}
		}

		server.send(JSON.stringify(this.buildHello(deviceId, plan)));

		return new Response(null, { status: 101, webSocket: client });
	}

	/**
	 * PRD 7: the App is told what it missed while offline. Reading the counters
	 * clears them, so the notice is shown once.
	 */
	private buildHello(deviceId: string, plan: string | undefined): RelayHello {
		const missed: MissedEntry[] = this.sql
			.exec<{ endpoint_id: string; count: number; since: number }>(
				"SELECT endpoint_id, count, since FROM missed WHERE count > 0",
			)
			.toArray()
			.map((row) => ({
				endpoint_id: row.endpoint_id,
				count: row.count,
				since: row.since,
			}));

		if (missed.length > 0) this.sql.exec("DELETE FROM missed");

		const period = monthKey();
		return {
			type: "relay.hello",
			protocol_version: PROTOCOL_VERSION,
			device_id: deviceId,
			missed,
			usage: {
				period,
				webhooks: this.counter(`month:${period}`),
				monthly_limit: planLimits(plan ?? this.getMeta("plan")).monthlyWebhooks,
			},
		};
	}

	async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
		if (typeof raw !== "string") return; // protocol is JSON text frames only

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return;
		}

		const result = appToCloudSchema.safeParse(parsed);
		if (!result.success) return;
		const message = result.data;

		const pending = this.pending.get(message.request_id);
		// No pending entry means the request already timed out, or this object was
		// re-created after hibernation. Nothing to do either way.
		if (!pending) return;

		if (message.type === "webhook.response") {
			this.settle(message.request_id, {
				status: message.status,
				headers: message.headers,
				body_b64: message.body_b64,
				reason: "delivered",
				duration_ms: message.duration_ms ?? Date.now() - pending.startedAt,
			});
			return;
		}

		// The App could not reach localhost at all. 502 rather than passing off a
		// fabricated 5xx as if it came from the user's server.
		this.settle(message.request_id, {
			status: 502,
			reason: "local_unavailable",
			duration_ms: Date.now() - pending.startedAt,
		});
	}

	async webSocketClose(ws: WebSocket) {
		this.failPendingFor(ws, "offline");
	}

	async webSocketError(ws: WebSocket) {
		this.failPendingFor(ws, "offline");
	}

	private failPendingFor(ws: WebSocket, reason: "offline") {
		for (const [id, pending] of this.pending) {
			if (pending.socket !== ws) continue;
			this.settle(id, { status: 503, reason });
		}
	}

	private settle(requestId: string, outcome: DispatchOutcome) {
		const pending = this.pending.get(requestId);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pending.delete(requestId);
		pending.resolve(outcome);
	}

	// ------------------------------------------------------------------ dispatch

	private async handleDispatch(request: Request): Promise<Response> {
		const payload = (await request.json()) as DispatchPayload;
		const outcome = await this.dispatch(payload);
		return Response.json(outcome);
	}

	private async dispatch(payload: DispatchPayload): Promise<DispatchOutcome> {
		const now = Date.now();
		const period = monthKey(now);
		const day = dayKey(now);

		this.setMeta("device_id", payload.device_id);

		// Hard ceilings first, before anything is delivered. Strongly consistent
		// because this object is the single writer for this device.
		if (this.counter(`month:${period}`) >= payload.monthly_limit) {
			return { status: 429, reason: "quota_month" };
		}
		if (this.counter(`day:${day}`) >= DEVICE_REQUESTS_PER_DAY) {
			return { status: 429, reason: "quota_day" };
		}

		const socket = this.activeSocket();
		if (!socket) {
			this.recordMissed(payload.endpoint_id, now);
			await this.ensureFlushAlarm();
			return { status: 503, reason: "offline" };
		}

		// Count before sending. A client that opens a socket and never answers
		// must still consume quota, or the ceiling is bypassable.
		this.increment(`month:${period}`);
		this.increment(`day:${day}`);
		this.markDirty(payload.endpoint_id, now);
		await this.ensureFlushAlarm();

		const requestId = crypto.randomUUID();
		const message: WebhookRequestMessage = {
			type: "webhook.request",
			request_id: requestId,
			endpoint_id: payload.endpoint_id,
			method: payload.method,
			path: payload.path,
			query: payload.query,
			headers: payload.headers,
			body_b64: payload.body_b64,
			body_encoding: "base64",
			received_at: now,
		};

		const outcome = new Promise<DispatchOutcome>((resolve) => {
			const timer = setTimeout(() => {
				// PRD 7: 30s and the provider gets a 504.
				this.settle(requestId, { status: 504, reason: "timeout" });
			}, payload.timeout_ms);

			this.pending.set(requestId, {
				resolve,
				socket,
				startedAt: now,
				timer,
			});
		});

		try {
			socket.send(JSON.stringify(message));
		} catch {
			this.settle(requestId, { status: 503, reason: "offline" });
		}

		return outcome;
	}

	/** The most recently established open socket. */
	private activeSocket(): WebSocket | null {
		let best: WebSocket | null = null;
		let bestAt = -1;
		for (const ws of this.ctx.getWebSockets()) {
			if (ws.readyState !== WebSocket.OPEN) continue;
			const attachment = ws.deserializeAttachment() as SocketAttachment | null;
			const at = attachment?.connected_at ?? 0;
			if (at >= bestAt) {
				bestAt = at;
				best = ws;
			}
		}
		return best;
	}

	// ------------------------------------------------------------------- counters

	private counter(key: string): number {
		const row = this.sql
			.exec<{ value: number }>("SELECT value FROM counters WHERE key = ?", key)
			.toArray()[0];
		return row?.value ?? 0;
	}

	private increment(key: string) {
		this.sql.exec(
			`INSERT INTO counters (key, value) VALUES (?, 1)
			 ON CONFLICT(key) DO UPDATE SET value = value + 1`,
			key,
		);
	}

	private recordMissed(endpointId: string, now: number) {
		this.sql.exec(
			`INSERT INTO missed (endpoint_id, count, since) VALUES (?, 1, ?)
			 ON CONFLICT(endpoint_id) DO UPDATE SET count = count + 1`,
			endpointId,
			now,
		);
	}

	private markDirty(endpointId: string, now: number) {
		this.sql.exec(
			`INSERT INTO dirty (endpoint_id, count, last_request_at) VALUES (?, 1, ?)
			 ON CONFLICT(endpoint_id) DO UPDATE SET
			   count = count + 1,
			   last_request_at = ?`,
			endpointId,
			now,
			now,
		);
	}

	private stats() {
		const period = monthKey();
		return {
			period,
			webhooks: this.counter(`month:${period}`),
			day: dayKey(),
			day_webhooks: this.counter(`day:${dayKey()}`),
			connected: this.activeSocket() !== null,
		};
	}

	// ---------------------------------------------------------------------- meta

	private setMeta(key: string, value: string) {
		if (!value) return;
		this.sql.exec(
			`INSERT INTO meta (key, value) VALUES (?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			key,
			value,
		);
	}

	private getMeta(key: string): string | undefined {
		return this.sql
			.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
			.toArray()[0]?.value;
	}

	private deviceId(): string | undefined {
		return this.getMeta("device_id");
	}

	// --------------------------------------------------------------------- flush

	private async ensureFlushAlarm() {
		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + FLUSH_INTERVAL_MS);
		}
	}

	/**
	 * Push counters to D1 in one batch so the control plane can report usage and
	 * the daily cron can find idle endpoints. Nothing here is on the hot path.
	 */
	async alarm() {
		const deviceId = this.deviceId();
		const rows = this.sql
			.exec<{ endpoint_id: string; count: number; last_request_at: number }>(
				"SELECT endpoint_id, count, last_request_at FROM dirty",
			)
			.toArray();

		if (!deviceId || rows.length === 0) {
			this.sql.exec("DELETE FROM dirty");
			return; // nothing dirty: let the alarm lapse instead of renewing it
		}

		const now = Date.now();
		const usageStatement = (period: string) =>
			this.env.DB.prepare(
				`INSERT INTO usage_months (device_id, period, webhooks, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(device_id, period) DO UPDATE SET
				   webhooks = excluded.webhooks,
				   updated_at = excluded.updated_at`,
			).bind(deviceId, period, this.counter(`month:${period}`), now);

		// Also flush the previous month: a tick that lands just after the UTC month
		// boundary would otherwise strand the tail of the old month's count.
		const previous = monthKey(now - 3 * 86_400_000);
		const periods = [monthKey(now)];
		if (previous !== periods[0] && this.counter(`month:${previous}`) > 0) {
			periods.push(previous);
		}

		const statements = [
			...periods.map(usageStatement),
			...rows.map((row) =>
				this.env.DB.prepare(
					`UPDATE endpoints
					 SET request_count = request_count + ?,
					     last_request_at = MAX(COALESCE(last_request_at, 0), ?)
					 WHERE id = ?`,
				).bind(row.count, row.last_request_at, row.endpoint_id),
			),
		];

		try {
			await this.env.DB.batch(statements);
		} catch (err) {
			// Leave `dirty` intact and try again next tick rather than losing counts.
			console.error("relay flush failed", err);
			await this.ctx.storage.setAlarm(Date.now() + FLUSH_INTERVAL_MS);
			return;
		}

		this.sql.exec("DELETE FROM dirty");
		this.pruneOldCounters();
	}

	/**
	 * Month/day keys accumulate forever otherwise. Both filters are scoped by
	 * prefix as well as ordering — 'day:' sorts before 'month:', so an
	 * unqualified `key < 'month:…'` would wipe every day counter.
	 */
	private pruneOldCounters() {
		const monthCutoff = new Date();
		monthCutoff.setUTCMonth(monthCutoff.getUTCMonth() - USAGE_RETENTION_MONTHS);
		this.sql.exec(
			"DELETE FROM counters WHERE key LIKE 'month:%' AND key < ?",
			`month:${monthKey(monthCutoff.getTime())}`,
		);

		this.sql.exec(
			"DELETE FROM counters WHERE key LIKE 'day:%' AND key < ?",
			`day:${dayKey(Date.now() - 7 * 86_400_000)}`,
		);
	}
}

/** 'YYYY-MM' in UTC. Month rollover then needs no reset job. */
export function monthKey(at: number = Date.now()): string {
	return new Date(at).toISOString().slice(0, 7);
}

/** 'YYYY-MM-DD' in UTC. */
export function dayKey(at: number = Date.now()): string {
	return new Date(at).toISOString().slice(0, 10);
}
