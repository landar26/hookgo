import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { assertAdmin } from "../../middleware/auth";
import { monthKey } from "../../relay/deviceRelay";
import type { AppContext } from "../../types";

/**
 * Ops overview: the numbers behind PRD 23.2's break-even targets and 23.3's
 * cost guardrails.
 *
 * Deliberately small. PRD 16.8 is explicit that this project's real cost is
 * maintenance time, and every number on this page is a query, a UI block and a
 * thing to re-verify. A metric that would not change a decision does not belong
 * here.
 *
 * Everything is derived from four D1 tables. The relay never sees payloads,
 * forwarding targets or secrets (PRD 3.3, 18.4), so nothing in PRD 23.1 —
 * signature failure rates, failure-class distribution, Recompute usage, MCP
 * install rate — is answerable here. Those are client-side facts and need the
 * telemetry pipeline that V0.4 calls for and that does not exist yet.
 */

/**
 * PRD 23.3 asks for "单个 endpoint 月请求量 > 10,000 → 人工核查是否滥用".
 *
 * The schema cannot answer that: endpoints.request_count is LIFETIME cumulative
 * and usage_months is keyed (device_id, period). This threshold is therefore
 * applied per DEVICE, which is the coarsest honest form of the same question.
 * The response says so in `caveats.heavy_is_device_level`; see the deferred
 * usage_endpoint_months rollup noted in the plan for the real fix.
 *
 * Kept here rather than in src/plans.ts: that file states it meters only what
 * costs server money and is read by the gateway on the hot path. An ops
 * triage threshold is neither.
 */
const HEAVY_DEVICE_MONTHLY_WEBHOOKS = 10_000;

const SIGNUP_MONTHS = 12;
const RELAY_MONTHS = 13;
const HEAVY_LIMIT = 20;

const DAY_MS = 86_400_000;

export class AdminOverview extends OpenAPIRoute {
	public schema = {
		tags: ["Admin"],
		summary: "Fleet counters, relay volume and the manual-review queue",
		operationId: "admin-overview",
		security: [{ bearerAuth: [] }],
		responses: {
			"200": {
				description: "Ops snapshot, with its own accuracy caveats attached",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						generated_at: z.number(),
						period: z.string(),
						devices: z.any(),
						signups_by_month: z.array(z.any()),
						endpoints: z.any(),
						relay_by_month: z.array(z.any()),
						heavy_devices: z.array(z.any()),
						caveats: z.any(),
					}),
				}),
			},
		},
	};

	public async handle(c: AppContext) {
		assertAdmin(c);

		const now = Date.now();
		const period = monthKey(now);

		const [devices, signups, endpoints, relay, heavy] = await c.env.DB.batch([
			c.env.DB.prepare(
				`SELECT COUNT(*) AS devices,
				        SUM(CASE WHEN plan = 'free' THEN 1 ELSE 0 END) AS free,
				        SUM(CASE WHEN plan = 'beta' THEN 1 ELSE 0 END) AS beta,
				        SUM(CASE WHEN plan = 'pro'  THEN 1 ELSE 0 END) AS pro,
				        SUM(CASE WHEN disabled_at IS NOT NULL THEN 1 ELSE 0 END) AS disabled,
				        SUM(CASE WHEN last_seen_at >= ?1 THEN 1 ELSE 0 END) AS active_7d,
				        SUM(CASE WHEN created_at   >= ?1 THEN 1 ELSE 0 END) AS new_7d,
				        SUM(CASE WHEN created_at   >= ?2 THEN 1 ELSE 0 END) AS new_30d
				 FROM devices`,
			).bind(now - 7 * DAY_MS, now - 30 * DAY_MS),

			// created_at is unix MILLISECONDS; the /1000 is not optional. Without
			// it every row buckets into 1970 and the chart still looks plausible.
			c.env.DB.prepare(
				`SELECT strftime('%Y-%m', created_at / 1000, 'unixepoch') AS period,
				        COUNT(*) AS devices
				 FROM devices
				 GROUP BY period
				 ORDER BY period DESC
				 LIMIT ?`,
			).bind(SIGNUP_MONTHS),

			c.env.DB.prepare(
				`SELECT COUNT(*) AS endpoints,
				        SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled,
				        SUM(CASE WHEN enabled = 0 AND disabled_reason = 'inactive_30d' THEN 1 ELSE 0 END) AS reclaimed,
				        SUM(CASE WHEN enabled = 0 AND disabled_reason = 'abuse'        THEN 1 ELSE 0 END) AS abuse,
				        SUM(CASE WHEN enabled = 0 AND disabled_reason = 'user'         THEN 1 ELSE 0 END) AS user_disabled,
				        SUM(CASE WHEN last_request_at IS NULL THEN 1 ELSE 0 END) AS never_used
				 FROM endpoints`,
			),

			c.env.DB.prepare(
				`SELECT period, SUM(webhooks) AS webhooks, COUNT(*) AS devices
				 FROM usage_months
				 GROUP BY period
				 ORDER BY period DESC
				 LIMIT ?`,
			).bind(RELAY_MONTHS),

			c.env.DB.prepare(
				`SELECT u.device_id, u.webhooks, d.plan, d.created_at, d.last_seen_at,
				        (SELECT COUNT(*) FROM endpoints e WHERE e.device_id = u.device_id) AS endpoint_count
				 FROM usage_months u
				 JOIN devices d ON d.id = u.device_id
				 WHERE u.period = ?1 AND u.webhooks >= ?2
				 ORDER BY u.webhooks DESC
				 LIMIT ?3`,
			).bind(period, HEAVY_DEVICE_MONTHLY_WEBHOOKS, HEAVY_LIMIT),
		]);

		return {
			success: true as const,
			result: {
				generated_at: now,
				period,
				devices: devices.results?.[0] ?? {},
				signups_by_month: signups.results ?? [],
				endpoints: endpoints.results?.[0] ?? {},
				relay_by_month: relay.results ?? [],
				heavy_devices: heavy.results ?? [],
				heavy_threshold: HEAVY_DEVICE_MONTHLY_WEBHOOKS,

				// Carried in the payload, not just in the page, so the honesty
				// cannot be lost to an HTML edit.
				caveats: {
					// endpoints.request_count, endpoints.last_request_at and
					// usage_months.webhooks are written only by the Durable
					// Object's alarm (FLUSH_INTERVAL_MS), and only while traffic
					// flows.
					staleness_seconds: 60,
					// See HEAVY_DEVICE_MONTHLY_WEBHOOKS above.
					heavy_is_device_level: true,
					// PRD 23.3 wants 中继成本 / 付费收入. Neither input exists in
					// this system: there is no billing integration, and the
					// licenses table is unused so every device defaults to
					// plan='beta' — conversion is structurally undefined, not
					// zero. A ratio computed from a guessed cost would be worse
					// than a blank, because it would get acted on.
					cost_revenue_ratio: null,
				},
			},
		};
	}
}
