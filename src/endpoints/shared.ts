import { ApiException } from "chanfana";
import type { EndpointRow } from "../types";

export class TooManyRequestsException extends ApiException {
	default_message = "Too many requests";
	status = 429;
	code = 4290;
}

export class QuotaExceededException extends ApiException {
	default_message = "Plan limit reached";
	status = 402;
	code = 4020;
}

export class EndpointNotFoundException extends ApiException {
	default_message = "Endpoint not found";
	status = 404;
	code = 4041;
}

export function clientIp(c: {
	req: { header: (name: string) => string | undefined };
}): string {
	return c.req.header("cf-connecting-ip") ?? c.req.header("x-real-ip") ?? "unknown";
}

/**
 * Everything the App needs to build URLs, derived from a single `PUBLIC_HOST`
 * var so that switching domains — including the emergency switch of PRD 19.2 #7
 * — is a one-line config change.
 */
export function publicUrls(env: Env) {
	const host = env.PUBLIC_HOST || "localhost:8787";
	const scheme = host.startsWith("localhost") || host.startsWith("127.0.0.1")
		? "http"
		: "https";
	const wsScheme = scheme === "http" ? "ws" : "wss";
	return {
		public_host: host,
		relay_url: `${wsScheme}://${host}/v1/relay`,
		hook_url_template: `${scheme}://${host}/hooks/{slug}`,
	};
}

export function hookUrl(env: Env, slug: string): string {
	return publicUrls(env).hook_url_template.replace("{slug}", slug);
}

/** Wire shape for an endpoint. The App adds provider/secret/forward_to locally. */
export function serialiseEndpoint(env: Env, row: EndpointRow) {
	return {
		id: row.id,
		slug: row.slug,
		url: hookUrl(env, row.slug),
		label: row.label,
		enabled: Boolean(row.enabled),
		disabled_reason: row.disabled_reason,
		created_at: row.created_at,
		last_request_at: row.last_request_at,
		request_count: row.request_count,
	};
}
