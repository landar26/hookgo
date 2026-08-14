import { MAX_BODY_BYTES } from "../plans";

/**
 * Abuse containment for the public gateway (PRD 19).
 *
 * The threat: `/hooks/:slug` forwards arbitrary public traffic to a user's
 * machine and returns that machine's response verbatim. Left open, the domain
 * becomes a free reverse proxy for phishing pages, and one Safe Browsing flag
 * kills every user's endpoint at once. Nothing else in this codebase matters if
 * that happens.
 */

// ------------------------------------------------------------ browser probing

/**
 * True when the request looks like a human pointing a browser at the URL.
 *
 * Primary signal is the `Sec-Fetch-*` family: browsers always send it on
 * navigation and no webhook sender ever does. `Upgrade-Insecure-Requests` is
 * likewise browser-only.
 *
 * Note the User-Agent is deliberately NOT a signal on its own — several real
 * providers (Slack, Shopify) send UA strings containing "Mozilla", so matching
 * on that would reject genuine webhooks. Accept: text/html is safe to use
 * because every provider sends a wildcard Accept or an explicit non-HTML type.
 */
export function looksLikeBrowser(request: Request): boolean {
	const h = request.headers;

	if (h.get("sec-fetch-mode") === "navigate") return true;
	if (h.get("sec-fetch-dest") === "document") return true;
	if (h.has("upgrade-insecure-requests")) return true;

	const accept = h.get("accept")?.toLowerCase() ?? "";
	if (accept.includes("text/html") || accept.includes("application/xhtml+xml")) {
		return true;
	}

	return false;
}

/**
 * Plain-text notice served instead of relaying. Plain text specifically: an HTML
 * page here would itself be renderable content on our domain.
 */
export function browserNotice(abuseEmail: string): Response {
	const body = [
		"hookgo webhook endpoint",
		"",
		"This URL forwards webhook requests to a developer's local machine.",
		"It is not a website and serves no browsable content.",
		"",
		"If you were sent here by an email, message or advert, it was not",
		`legitimate. Please report it to ${abuseEmail}.`,
		"",
	].join("\n");

	return new Response(body, {
		status: 200,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"x-robots-tag": "noindex, nofollow",
			"x-hookgo-relay": "blocked-browser",
		},
	});
}

// --------------------------------------------------------- response sanitising

/**
 * Content types we are willing to pass back from a user's machine to the
 * public internet (PRD 19.2 #2). Anything renderable as a page is excluded.
 */
const ALLOWED_RESPONSE_TYPES = [
	"application/json",
	"text/plain",
	"application/xml",
	"text/xml",
];

function isAllowedResponseType(contentType: string | undefined): boolean {
	if (!contentType) return true; // no type declared; body is still length-checked
	const essence = contentType.split(";")[0].trim().toLowerCase();
	if (essence === "") return true;
	if (ALLOWED_RESPONSE_TYPES.includes(essence)) return true;
	// application/problem+json, application/vnd.api+json, ...
	if (essence.startsWith("application/") && essence.endsWith("+json")) return true;
	if (essence.startsWith("application/") && essence.endsWith("+xml")) return true;
	return false;
}

/**
 * Response headers allowed back out. Everything else — `set-cookie` above all —
 * is dropped. No mainstream provider inspects webhook response headers, so a
 * tight allowlist costs nothing.
 */
const ALLOWED_RESPONSE_HEADERS = new Set([
	"content-type",
	"content-language",
	"retry-after",
]);

export interface SanitisedBody {
	body: Uint8Array | string;
	headers: Record<string, string>;
	/** Set when the original body was withheld. */
	replaced?: "content_type" | "too_large";
}

/**
 * Keep the status code (PRD 7 requires it be relayed verbatim — the status is
 * what the provider's retry logic reads) but withhold any body we would not be
 * comfortable hosting.
 */
export function sanitiseRelayedResponse(
	rawHeaders: Record<string, string>,
	body: Uint8Array,
): SanitisedBody {
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(rawHeaders)) {
		const name = key.toLowerCase();
		if (ALLOWED_RESPONSE_HEADERS.has(name)) headers[name] = value;
	}

	if (body.byteLength > MAX_BODY_BYTES) {
		return {
			body: "hookgo: response from local server withheld (too large)",
			headers: { "content-type": "text/plain; charset=utf-8" },
			replaced: "too_large",
		};
	}

	if (!isAllowedResponseType(headers["content-type"])) {
		return {
			body:
				"hookgo: response body withheld. This relay only returns JSON, XML or " +
				"plain text to the public internet. The status code above is the real " +
				"status returned by the local server.",
			headers: { "content-type": "text/plain; charset=utf-8" },
			replaced: "content_type",
		};
	}

	return { body, headers };
}

// ------------------------------------------------------------------ body limit

export type CappedBody =
	| { ok: true; bytes: Uint8Array }
	| { ok: false; reason: "too_large" };

/**
 * Read a request body, refusing anything over `max` bytes (PRD 19.2 #5).
 *
 * Content-Length is only a hint — it is absent on chunked requests and a hostile
 * client can lie — so the stream is counted as it arrives and abandoned the
 * moment it goes over.
 */
export async function readBodyCapped(
	request: Request,
	max: number = MAX_BODY_BYTES,
): Promise<CappedBody> {
	const declared = request.headers.get("content-length");
	if (declared !== null) {
		const n = Number(declared);
		if (Number.isFinite(n) && n > max) return { ok: false, reason: "too_large" };
	}

	if (!request.body) return { ok: true, bytes: new Uint8Array(0) };

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > max) {
				await reader.cancel().catch(() => {});
				return { ok: false, reason: "too_large" };
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, bytes };
}

// --------------------------------------------------------------------- headers

/**
 * Hop-by-hop and Cloudflare-injected headers that must not be shown to the App
 * as if the provider had sent them.
 */
const STRIPPED_REQUEST_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"content-length",
	"host",
	"cf-connecting-ip",
	"cf-ipcountry",
	"cf-ray",
	"cf-visitor",
	"cf-ew-via",
	"cf-worker",
	"cdn-loop",
	"x-forwarded-proto",
	"x-real-ip",
]);

/**
 * Snapshot the provider's headers for the App.
 *
 * Signature headers (stripe-signature, x-hub-signature-256, ...) must survive
 * untouched — they are the entire point. Only transport plumbing is removed.
 */
export function collectRequestHeaders(request: Request): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of request.headers.entries()) {
		const name = key.toLowerCase();
		if (STRIPPED_REQUEST_HEADERS.has(name)) continue;
		out[name] = value;
	}
	return out;
}

/** Plain-text error with the relay's own diagnostic header. */
export function relayError(
	status: number,
	message: string,
	extra: Record<string, string> = {},
): Response {
	return new Response(`${message}\n`, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
			"x-hookgo-relay": "error",
			...extra,
		},
	});
}
