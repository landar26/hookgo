import { z } from "zod";

/**
 * WebSocket envelopes exchanged between the relay and the desktop App.
 *
 * Bodies travel base64-encoded (`body_b64`) rather than as a bare JSON string.
 * A bare string cannot represent non-UTF-8 bytes and silently normalises the
 * ones it can, which destroys byte-for-byte fidelity of the raw body. Every
 * provider's HMAC is computed over exactly those bytes, so a lossy body would
 * break signature verification — the one capability the whole product is built
 * on (PRD 1.2, 9, 9.2.1). Base64 costs ~33% bandwidth and buys exactness.
 *
 * This started life as a deviation: PRD 18.3 originally specified a bare `body`
 * string. PRD v2.1 adopted `body_b64` as the spec, for exactly the reason above.
 * Do not "simplify" it back to a string.
 *
 * This file is the contract with the Swift client; see docs/protocol.md.
 */

export const PROTOCOL_VERSION = 1;

/** A header map. Header names are lower-cased before being put on the wire. */
export const headerMapSchema = z.record(z.string(), z.string());

// ---------------------------------------------------------------- Cloud → App

export const missedEntrySchema = z.object({
	endpoint_id: z.string(),
	/** Requests rejected with 503 while this device was offline. */
	count: z.number().int().nonnegative(),
	/** When the first of those was rejected (unix ms). */
	since: z.number().int().nonnegative(),
});

/**
 * Sent immediately after the socket is accepted. `missed` powers the PRD 7
 * prompt: "你离线期间有 3 个 webhook 被拒绝". Reading it clears the counters.
 */
export const relayHelloSchema = z.object({
	type: z.literal("relay.hello"),
	protocol_version: z.number().int(),
	device_id: z.string(),
	missed: z.array(missedEntrySchema),
	/** Webhooks relayed this UTC month, and the plan ceiling. */
	usage: z.object({
		period: z.string(),
		webhooks: z.number().int().nonnegative(),
		monthly_limit: z.number().int().positive(),
	}),
});

export const webhookRequestSchema = z.object({
	type: z.literal("webhook.request"),
	request_id: z.string(),
	endpoint_id: z.string(),
	method: z.string(),
	/** Public path as the provider called it, e.g. "/hooks/a8Fk3Lp9Qx7m". */
	path: z.string(),
	/** Raw query string without the leading "?" ("" when absent). */
	query: z.string(),
	headers: headerMapSchema,
	body_b64: z.string(),
	body_encoding: z.literal("base64"),
	received_at: z.number().int(),
});

export const relayErrorSchema = z.object({
	type: z.literal("relay.error"),
	code: z.string(),
	message: z.string(),
});

export const cloudToAppSchema = z.discriminatedUnion("type", [
	relayHelloSchema,
	webhookRequestSchema,
	relayErrorSchema,
]);

// ---------------------------------------------------------------- App → Cloud

/** localhost answered; relay its status/headers/body back to the provider. */
export const webhookResponseSchema = z.object({
	type: z.literal("webhook.response"),
	request_id: z.string(),
	status: z.number().int().min(100).max(599),
	headers: headerMapSchema.default({}),
	body_b64: z.string().default(""),
	body_encoding: z.literal("base64").default("base64"),
	/** Round-trip to localhost in ms, for observability only. */
	duration_ms: z.number().int().nonnegative().optional(),
});

/**
 * The App could not reach localhost at all (connection refused, DNS, TLS).
 * Distinct from a 5xx *from* localhost — the gateway turns this into a 502 so
 * the provider's retry semantics stay meaningful.
 */
export const webhookErrorSchema = z.object({
	type: z.literal("webhook.error"),
	request_id: z.string(),
	reason: z.enum(["local_unavailable", "local_timeout", "forward_refused"]),
	message: z.string().optional(),
});

export const appToCloudSchema = z.discriminatedUnion("type", [
	webhookResponseSchema,
	webhookErrorSchema,
]);

export type MissedEntry = z.infer<typeof missedEntrySchema>;
export type RelayHello = z.infer<typeof relayHelloSchema>;
export type WebhookRequestMessage = z.infer<typeof webhookRequestSchema>;
export type WebhookResponseMessage = z.infer<typeof webhookResponseSchema>;
export type WebhookErrorMessage = z.infer<typeof webhookErrorSchema>;
export type AppToCloud = z.infer<typeof appToCloudSchema>;
export type CloudToApp = z.infer<typeof cloudToAppSchema>;

// ------------------------------------------- Gateway <-> Durable Object (internal)

/** What the DO hands back to the gateway for one dispatched webhook. */
export interface DispatchOutcome {
	status: number;
	headers?: Record<string, string>;
	body_b64?: string;
	/** Machine-readable reason when the relay itself produced the status. */
	reason?:
		| "delivered"
		| "offline"
		| "timeout"
		| "quota_month"
		| "quota_day"
		| "local_unavailable";
	duration_ms?: number;
}

export interface DispatchPayload {
	endpoint_id: string;
	device_id: string;
	method: string;
	path: string;
	query: string;
	headers: Record<string, string>;
	body_b64: string;
	monthly_limit: number;
	timeout_ms: number;
}
