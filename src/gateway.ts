import { Hono } from "hono";
import { ABUSE_EMAIL } from "./constants";
import { toBase64, fromBase64 } from "./lib/crypto";
import { isValidSlug } from "./lib/ids";
import {
	browserNotice,
	collectRequestHeaders,
	looksLikeBrowser,
	readBodyCapped,
	relayError,
	sanitiseRelayedResponse,
} from "./lib/http";
import {
	DEFAULT_FORWARD_TIMEOUT_MS,
	MAX_BODY_BYTES,
	SLUG_CACHE_TTL_SECONDS,
	planLimits,
} from "./plans";
import type { DispatchOutcome, DispatchPayload } from "./relay/protocol";

interface Resolved {
	endpoint_id: string;
	device_id: string;
	enabled: number;
	endpoint_disabled_reason: string | null;
	plan: string;
	device_disabled_at: number | null;
}

export const gateway = new Hono<{ Bindings: Env }>();

/**
 * The public webhook entry point: `POST https://hooks.<domain>/hooks/:slug`.
 *
 * Checks run cheapest-first so that an abusive flood is rejected before it can
 * cost a D1 read or wake a Durable Object.
 */
gateway.all("/hooks/:slug", async (c) => {
	const slug = c.req.param("slug");
	const request = c.req.raw;

	// 1. Browser probe (PRD 19.2 #1). By far the highest-leverage defence: it
	//    removes the "free reverse proxy for phishing pages" scenario that can
	//    get the whole domain blacklisted, and no webhook sender is affected.
	if (looksLikeBrowser(request)) {
		return browserNotice(ABUSE_EMAIL);
	}

	if (!isValidSlug(slug)) {
		return relayError(404, "hookgo: unknown endpoint");
	}

	// 2. Body ceiling (PRD 19.2 #5).
	const body = await readBodyCapped(request, MAX_BODY_BYTES);
	if (!body.ok) {
		return relayError(413, "hookgo: request body exceeds 1 MB");
	}

	// 3. Per-endpoint rate limit (PRD 19.2 #3). Keyed on the slug so one noisy
	//    endpoint cannot starve another, and cheap enough that it never wakes a DO.
	const { success } = await c.env.GATEWAY_RL.limit({ key: slug });
	if (!success) {
		return relayError(429, "hookgo: too many requests for this endpoint", {
			"retry-after": "60",
		});
	}

	// 4. slug -> device. Cached so a busy endpoint does not read D1 per request.
	const resolved = await resolveSlug(c.env, slug);
	if (!resolved) {
		return relayError(404, "hookgo: unknown endpoint");
	}
	if (resolved.device_disabled_at !== null) {
		return relayError(403, "hookgo: this device has been disabled");
	}
	if (!resolved.enabled) {
		const reason = resolved.endpoint_disabled_reason;
		const detail =
			reason === "inactive_30d"
				? "hookgo: endpoint disabled after 30 days without traffic. Re-enable it in the app."
				: "hookgo: endpoint disabled";
		return relayError(403, detail);
	}

	// 5. Hand off to the device's Durable Object.
	const url = new URL(request.url);
	const payload: DispatchPayload = {
		endpoint_id: resolved.endpoint_id,
		device_id: resolved.device_id,
		method: request.method,
		path: url.pathname,
		query: url.search.replace(/^\?/, ""),
		headers: collectRequestHeaders(request),
		// Base64, not a raw string: byte-exact bodies are what signature
		// verification depends on. See src/relay/protocol.ts.
		body_b64: toBase64(body.bytes),
		monthly_limit: planLimits(resolved.plan).monthlyWebhooks,
		timeout_ms: forwardTimeoutMs(c.env),
	};

	const stub = c.env.RELAY.get(c.env.RELAY.idFromName(resolved.device_id));
	let outcome: DispatchOutcome;
	try {
		const response = await stub.fetch("https://relay.internal/dispatch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});
		outcome = (await response.json()) as DispatchOutcome;
	} catch (err) {
		console.error("dispatch failed", err);
		return relayError(503, "hookgo: relay unavailable");
	}

	return renderOutcome(outcome, c.env);
});

/**
 * Translate the relay's outcome into the response the provider sees.
 *
 * PRD 7 requires localhost's status code to travel back verbatim rather than
 * the relay always answering 200 — providers key their retry and their
 * dashboards off it.
 */
function renderOutcome(outcome: DispatchOutcome, env: Env): Response {
	const diagnostic = outcome.reason ?? "unknown";

	if (outcome.reason && outcome.reason !== "delivered") {
		const messages: Record<string, string> = {
			offline:
				"hookgo: the desktop app for this endpoint is offline. The request was not delivered.",
			timeout:
				"hookgo: the local server did not respond within the forwarding timeout.",
			quota_month: `hookgo: monthly relay quota exhausted. See ${env.PUBLIC_HOST ?? "the app"} for limits.`,
			quota_day: "hookgo: daily relay quota exhausted for this device.",
			local_unavailable:
				"hookgo: the desktop app could not reach the local forwarding target.",
		};
		const extra: Record<string, string> = { "x-hookgo-relay": diagnostic };
		if (outcome.reason === "quota_month" || outcome.reason === "quota_day") {
			extra["retry-after"] = "3600";
		}
		return relayError(
			outcome.status,
			messages[outcome.reason] ?? "hookgo: relay error",
			extra,
		);
	}

	const rawBody = outcome.body_b64 ? fromBase64(outcome.body_b64) : new Uint8Array(0);
	// PRD 19.2 #2: never hand text/html from a user's machine back to the public
	// internet, and never relay Set-Cookie.
	const sanitised = sanitiseRelayedResponse(outcome.headers ?? {}, rawBody);

	const headers = new Headers(sanitised.headers);
	headers.set("x-hookgo-relay", "delivered");
	headers.set("x-content-type-options", "nosniff");
	headers.set("cache-control", "no-store");
	if (sanitised.replaced) {
		headers.set("x-hookgo-body-withheld", sanitised.replaced);
	}
	if (outcome.duration_ms !== undefined) {
		headers.set("x-hookgo-duration-ms", String(outcome.duration_ms));
	}

	// 204/304 must not carry a body.
	const bodyless = outcome.status === 204 || outcome.status === 304;
	return new Response(bodyless ? null : sanitised.body, {
		status: outcome.status,
		headers,
	});
}

function forwardTimeoutMs(env: Env): number {
	const raw = Number(env.FORWARD_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FORWARD_TIMEOUT_MS;
}

const SLUG_CACHE_ORIGIN = "https://slug-cache.hookgo.internal";

function slugCacheKey(slug: string): Request {
	return new Request(`${SLUG_CACHE_ORIGIN}/${slug}`);
}

async function resolveSlug(env: Env, slug: string): Promise<Resolved | null> {
	const cache = caches.default;
	const key = slugCacheKey(slug);

	const hit = await cache.match(key);
	if (hit) {
		const cached = (await hit.json()) as Resolved | { missing: true };
		return "missing" in cached ? null : cached;
	}

	const row = await env.DB.prepare(
		`SELECT e.id AS endpoint_id,
		        e.device_id,
		        e.enabled,
		        e.disabled_reason AS endpoint_disabled_reason,
		        d.plan,
		        d.disabled_at AS device_disabled_at
		 FROM endpoints e
		 JOIN devices d ON d.id = e.device_id
		 WHERE e.slug = ?`,
	)
		.bind(slug)
		.first<Resolved>();

	// Negative results are cached too, otherwise slug-scanning turns into a D1
	// read amplifier. Kept short so a newly created endpoint goes live quickly.
	await cache.put(
		key,
		Response.json(row ?? { missing: true }, {
			headers: {
				"cache-control": `max-age=${row ? SLUG_CACHE_TTL_SECONDS : 10}`,
			},
		}),
	);

	return row ?? null;
}

/**
 * Drop a slug from the edge cache. Called whenever an endpoint is created,
 * toggled or deleted so the change is not held back by the TTL — this is also
 * the path that makes the abuse kill switch effective within seconds
 * (PRD 19.2 #6).
 */
export async function invalidateSlugCache(slug: string): Promise<void> {
	await caches.default.delete(slugCacheKey(slug));
}
