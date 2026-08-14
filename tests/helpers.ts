import { SELF } from "cloudflare:test";
import { expect } from "vitest";

export const BASE = "http://local.test";

interface Envelope<T> {
	success: boolean;
	result: T;
	errors?: { code: number; message: string }[];
}

export interface RegisteredDevice {
	device_id: string;
	device_token: string;
	plan: string;
}

export interface CreatedEndpoint {
	id: string;
	slug: string;
	url: string;
	enabled: boolean;
}

/**
 * Registration is rate limited per source IP (5/min), so each call presents a
 * fresh one — otherwise the sixth test to register would fail on the limiter
 * rather than on anything it was trying to assert.
 */
export async function registerDevice(): Promise<RegisteredDevice> {
	const response = await SELF.fetch(`${BASE}/v1/devices/register`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"cf-connecting-ip": crypto.randomUUID(),
		},
		body: JSON.stringify({ platform: "macos", app_version: "0.1.0-test" }),
	});
	expect(response.status).toBe(200);
	const body = await response.json<Envelope<RegisteredDevice>>();
	expect(body.success).toBe(true);
	return body.result;
}

export async function createEndpoint(
	token: string,
	label = "test",
): Promise<CreatedEndpoint> {
	const response = await SELF.fetch(`${BASE}/v1/endpoints`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ label }),
	});
	expect(response.status).toBe(200);
	const body = await response.json<Envelope<CreatedEndpoint>>();
	return body.result;
}

/** Headers a real provider sends. Notably no Sec-Fetch-* and no text/html. */
export const STRIPE_HEADERS: Record<string, string> = {
	"content-type": "application/json",
	accept: "*/*; q=0.5, application/json",
	"user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)",
	"stripe-signature": "t=1755172302,v1=5257a8bd0f0e0a0b1c2d3e4f",
};

export function postToHook(
	slug: string,
	body: string | Uint8Array,
	headers: Record<string, string> = STRIPE_HEADERS,
): Promise<Response> {
	return SELF.fetch(`${BASE}/hooks/${slug}`, {
		method: "POST",
		headers,
		body,
	});
}

// ------------------------------------------------------------------- WebSocket

export interface RelaySocket {
	ws: WebSocket;
	/** Next message, optionally waiting for a particular `type`. */
	next(type?: string, timeoutMs?: number): Promise<any>;
	send(message: unknown): void;
	close(): void;
}

/**
 * Open the desktop side of the relay.
 *
 * The listener is attached in the same synchronous turn as `accept()` so the
 * `relay.hello` the Durable Object sends during the handshake cannot be missed.
 */
export async function connectRelay(token: string): Promise<RelaySocket> {
	const response = await SELF.fetch(`${BASE}/v1/relay`, {
		headers: {
			upgrade: "websocket",
			authorization: `Bearer ${token}`,
			"x-hookgo-app-version": "0.1.0-test",
		},
	});

	expect(response.status).toBe(101);
	const ws = response.webSocket;
	if (!ws) throw new Error("expected a WebSocket in the relay response");

	const buffered: any[] = [];
	const waiters: { type?: string; resolve: (v: any) => void }[] = [];

	ws.accept();
	ws.addEventListener("message", (event) => {
		const message = JSON.parse(event.data as string);
		const index = waiters.findIndex(
			(w) => w.type === undefined || w.type === message.type,
		);
		if (index >= 0) {
			waiters.splice(index, 1)[0].resolve(message);
		} else {
			buffered.push(message);
		}
	});

	return {
		ws,
		next(type?: string, timeoutMs = 5000) {
			const index = buffered.findIndex(
				(m) => type === undefined || m.type === type,
			);
			if (index >= 0) return Promise.resolve(buffered.splice(index, 1)[0]);

			return new Promise((resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error(`timed out waiting for ${type ?? "any"}`)),
					timeoutMs,
				);
				waiters.push({
					type,
					resolve: (value) => {
						clearTimeout(timer);
						resolve(value);
					},
				});
			});
		},
		send(message: unknown) {
			ws.send(JSON.stringify(message));
		},
		close() {
			ws.close(1000, "test done");
		},
	};
}

export function b64(text: string): string {
	return btoa(text);
}

export function fromB64(b64text: string): Uint8Array {
	const binary = atob(b64text);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}
