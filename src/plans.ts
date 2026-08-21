/**
 * Plan limits and relay constants.
 *
 * Mirrors PRD 16.4. This file meters only what actually costs server money:
 * relay quota and endpoint count. Free is 3 endpoints / 500 requests a month;
 * the paid tier is a $2 one-time purchase with 20,000 requests a month and no
 * practical endpoint limit.
 *
 * Feature gating is NOT here and must not migrate here. Signature Recompute and
 * the Pro half of the MCP server (PRD 9.2.1, 11.2) are pure client-side compute
 * — the App gates them against the `plan` field from GET /v1/devices/me. The
 * server never learns which features a build exposes, and could not enforce
 * them anyway without seeing secrets it deliberately never receives (PRD 9.3).
 */

export type PlanName = "free" | "beta" | "pro";

/**
 * Anti-abuse ceiling for the paid plan, kept finite so the endpoint-count check
 * in POST /v1/endpoints stays a plain comparison and endpoint creation cannot
 * become an unbounded D1 write vector. High enough that no honest user meets it.
 */
export const PAID_ENDPOINT_CEILING = 20_000;

export interface PlanLimits {
	maxEndpoints: number;
	monthlyWebhooks: number;
}

export const PLANS: Record<PlanName, PlanLimits> = {
	free: { maxEndpoints: 3, monthlyWebhooks: 500 },
	// Public beta: paid quota at no charge. PRD 16.3 — the paywall is *shown*
	// from day one but not enforced, so switching it on later is a promise kept
	// rather than a price hike.
	beta: { maxEndpoints: PAID_ENDPOINT_CEILING, monthlyWebhooks: 20_000 },
	// The $2 one-time purchase. Sold as "unlimited endpoints"; the ceiling below
	// is an anti-abuse bound, not a product limit.
	pro: { maxEndpoints: PAID_ENDPOINT_CEILING, monthlyWebhooks: 20_000 },
};

export const DEFAULT_PLAN: PlanName = "beta";

export function planLimits(plan: string | null | undefined): PlanLimits {
	return PLANS[(plan ?? DEFAULT_PLAN) as PlanName] ?? PLANS[DEFAULT_PLAN];
}

/** Per-endpoint ceiling, enforced by the GATEWAY_RL binding (PRD 19.2 #3). */
export const ENDPOINT_REQUESTS_PER_MINUTE = 60;

/** Per-device daily ceiling, enforced in the Durable Object (PRD 19.2 #3). */
export const DEVICE_REQUESTS_PER_DAY = 5_000;

/** PRD 19.2 #5. */
export const MAX_BODY_BYTES = 1_048_576;

/** PRD 7. Overridable via the FORWARD_TIMEOUT_MS var so tests can run fast. */
export const DEFAULT_FORWARD_TIMEOUT_MS = 30_000;

/** PRD 16.6 #2: no request in this many days disables the endpoint. */
export const INACTIVE_RECLAIM_DAYS = 30;

/** How long the gateway caches a slug -> device lookup. */
export const SLUG_CACHE_TTL_SECONDS = 60;

/** Skip the last_seen_at write unless the stored value is older than this. */
export const LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;

/** Retention for usage_months rows, trimmed by the daily cron. */
export const USAGE_RETENTION_MONTHS = 13;
