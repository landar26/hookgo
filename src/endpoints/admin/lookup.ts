import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { isValidSlug } from "../../lib/ids";
import { assertAdmin } from "../../middleware/auth";
import { monthKey } from "../../relay/deviceRelay";
import type { AppContext, DeviceRow, EndpointRow } from "../../types";
import { hookUrl, serialiseEndpoint } from "../shared";

/**
 * The takedown workbench (PRD 19.2 #6): "收到举报能在 5 分钟内禁用单个 endpoint".
 *
 * `AdminDisableEndpoint` is the switch; this is the part that lets the operator
 * see what they are about to pull before pulling it. Without it the five-minute
 * SLA is served by a curl against a slug hand-extracted from a complaint email,
 * with no idea what the endpoint is, who owns it, or how many siblings the same
 * device is running.
 *
 * Everything returned here is a column of devices/endpoints/usage_months. The
 * server has no payloads, no forwarding targets and no signing secrets to leak
 * (PRD 3.3, 18.4) — `label` is the only user-authored string in the response,
 * which is why the console renders it via textContent only.
 */

/** How many months of usage to show for the device behind a report. */
const USAGE_MONTHS = 3;

/**
 * An abuse report contains a URL, not an identifier.
 *
 * Accepts "https://hookgo.deeptrans.pro/hooks/aB3…?x=1", "/hooks/aB3…", or a bare
 * id, and reduces all three to the last path segment. Done server-side so the
 * documented curl path (README) gets the same convenience as the console.
 */
export function normaliseQuery(raw: string): string {
	const trimmed = raw.trim();
	let path = trimmed;
	try {
		path = new URL(trimmed).pathname;
	} catch {
		// Not an absolute URL. Treat the input as a path or a bare identifier.
	}
	return path.split("/").filter(Boolean).pop() ?? trimmed;
}

type Kind = "slug" | "endpoint_id" | "device_id" | "unknown";

function classify(q: string): Kind {
	if (isValidSlug(q)) return "slug";
	if (q.startsWith("ep_")) return "endpoint_id";
	if (q.startsWith("dev_")) return "device_id";
	return "unknown";
}

function serialiseDevice(row: DeviceRow) {
	return {
		id: row.id,
		plan: row.plan,
		platform: row.platform,
		app_version: row.app_version,
		created_at: row.created_at,
		last_seen_at: row.last_seen_at,
		disabled_at: row.disabled_at,
		disabled_reason: row.disabled_reason,
	};
}

export class AdminLookup extends OpenAPIRoute {
	public schema = {
		tags: ["Admin"],
		summary: "Resolve a reported URL, slug, endpoint id or device id",
		operationId: "admin-lookup",
		security: [{ bearerAuth: [] }],
		request: {
			query: z.object({
				q: z
					.string()
					.min(1)
					.max(512)
					.describe("A hooks URL, a slug, an ep_… id or a dev_… id"),
			}),
		},
		responses: {
			"200": {
				description:
					"What the identifier is and who owns it. Also returned, with " +
					"null fields, when nothing matches — a typo in a pasted report " +
					"must not read as a server error.",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						query: z.string(),
						kind: z.enum(["slug", "endpoint_id", "device_id", "unknown"]),
						endpoint: z.any().nullable(),
						device: z.any().nullable(),
						connected: z.boolean(),
						usage: z.array(z.any()),
						sibling_endpoints: z.array(z.any()),
					}),
				}),
			},
		},
	};

	public async handle(c: AppContext) {
		assertAdmin(c);
		const data = await this.getValidatedData<typeof this.schema>();

		const q = normaliseQuery(data.query.q);
		const kind = classify(q);

		const empty = {
			success: true as const,
			result: {
				query: q,
				kind,
				endpoint: null,
				device: null,
				connected: false,
				usage: [] as unknown[],
				sibling_endpoints: [] as unknown[],
			},
		};

		if (kind === "unknown") return empty;

		// One statement covers slug and endpoint id, so the console works with
		// whichever form the report happened to contain.
		let endpointRow: EndpointRow | null = null;
		let deviceId: string;

		if (kind === "device_id") {
			deviceId = q;
		} else {
			endpointRow = await c.env.DB.prepare(
				"SELECT * FROM endpoints WHERE slug = ?1 OR id = ?1",
			)
				.bind(q)
				.first<EndpointRow>();
			if (!endpointRow) return empty;
			deviceId = endpointRow.device_id;
		}

		const deviceRow = await c.env.DB.prepare(
			"SELECT * FROM devices WHERE id = ?",
		)
			.bind(deviceId)
			.first<DeviceRow>();

		if (!deviceRow) return empty;

		// Siblings are what turn a takedown into a real one: a beta device may
		// hold five endpoints (plans.ts), so disabling only the reported slug
		// leaves four running.
		const siblings = await c.env.DB.prepare(
			`SELECT * FROM endpoints WHERE device_id = ?
			 ORDER BY created_at DESC`,
		)
			.bind(deviceId)
			.all<EndpointRow>();

		const usage = await c.env.DB.prepare(
			`SELECT period, webhooks, updated_at FROM usage_months
			 WHERE device_id = ? ORDER BY period DESC LIMIT ?`,
		)
			.bind(deviceId, USAGE_MONTHS)
			.all<{ period: string; webhooks: number; updated_at: number }>();

		// Worth the extra hop: an offline device's endpoint is already answering
		// 503 and is not the live emergency the report implies. Same pattern as
		// GET /v1/devices/me — best effort, never fails the lookup.
		let connected = false;
		try {
			const stub = c.env.RELAY.get(c.env.RELAY.idFromName(deviceId));
			const stats = (await (
				await stub.fetch("https://relay.internal/stats")
			).json()) as { connected: boolean };
			connected = stats.connected;
		} catch {
			// The DO being unreachable must not block a takedown.
		}

		return {
			success: true as const,
			result: {
				query: q,
				kind,
				endpoint: endpointRow
					? {
							...serialiseEndpoint(c.env, endpointRow),
							disabled_at: endpointRow.disabled_at,
						}
					: null,
				device: serialiseDevice(deviceRow),
				connected,
				usage: usage.results ?? [],
				sibling_endpoints: (siblings.results ?? []).map((row) => ({
					...serialiseEndpoint(c.env, row),
					disabled_at: row.disabled_at,
					url: hookUrl(c.env, row.slug),
				})),
				current_period: monthKey(),
			},
		};
	}
}
