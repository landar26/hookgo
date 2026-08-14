import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { monthKey } from "../../src/relay/deviceRelay";
import {
	b64,
	BASE,
	connectRelay,
	createEndpoint,
	fromB64,
	postToHook,
	registerDevice,
} from "../helpers";

describe("relay round trip", () => {
	it("delivers a webhook and relays localhost's response verbatim", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);

		const hello = await socket.next("relay.hello");
		expect(hello.device_id).toBe(device.device_id);
		expect(hello.missed).toEqual([]);
		expect(hello.usage.monthly_limit).toBe(20_000);

		const payload = JSON.stringify({
			type: "payment_intent.succeeded",
			amount: 100,
		});

		const inFlight = postToHook(endpoint.slug, payload);

		const request = await socket.next("webhook.request");
		expect(request.method).toBe("POST");
		expect(request.endpoint_id).toBe(endpoint.id);
		expect(request.path).toBe(`/hooks/${endpoint.slug}`);
		expect(request.body_encoding).toBe("base64");
		// The signature header must arrive untouched — it is the whole point.
		expect(request.headers["stripe-signature"]).toBe(
			"t=1755172302,v1=5257a8bd0f0e0a0b1c2d3e4f",
		);
		// Transport plumbing must not be presented as provider headers.
		expect(request.headers).not.toHaveProperty("host");
		expect(request.headers).not.toHaveProperty("content-length");

		socket.send({
			type: "webhook.response",
			request_id: request.request_id,
			status: 201,
			headers: { "content-type": "application/json" },
			body_b64: b64(JSON.stringify({ received: true })),
			body_encoding: "base64",
			duration_ms: 42,
		});

		const response = await inFlight;
		// PRD 7: the provider must see localhost's status, not a fixed 200.
		expect(response.status).toBe(201);
		expect(response.headers.get("x-hookgo-relay")).toBe("delivered");
		expect(response.headers.get("x-hookgo-duration-ms")).toBe("42");
		expect(await response.json()).toEqual({ received: true });

		socket.close();
	});

	it("preserves the body byte for byte", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		// A raw body that a bare-JSON-string protocol would corrupt: multi-byte
		// UTF-8, a lone CRLF, and a byte sequence that is not valid UTF-8 at all.
		// Signature verification is computed over exactly these bytes, so any
		// normalisation here breaks the product's core feature.
		const bytes = new Uint8Array([
			0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, // {"a":"
			0xe2, 0x82, 0xac, // € (3-byte UTF-8)
			0xf0, 0x9f, 0x92, 0xb0, // 💰 (4-byte UTF-8)
			0x0d, 0x0a, // CRLF
			0xff, 0xfe, // invalid UTF-8
			0x22, 0x7d, // "}
		]);

		const inFlight = postToHook(endpoint.slug, bytes, {
			"content-type": "application/json",
			accept: "*/*",
			"user-agent": "Stripe/1.0",
		});

		const request = await socket.next("webhook.request");
		const decoded = fromB64(request.body_b64);
		expect(Array.from(decoded)).toEqual(Array.from(bytes));

		socket.send({
			type: "webhook.response",
			request_id: request.request_id,
			status: 200,
			headers: { "content-type": "text/plain" },
			body_b64: "",
		});
		await inFlight;
		socket.close();
	});

	it("returns 503 while offline and reports what was missed on reconnect", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		for (let i = 0; i < 3; i++) {
			const response = await postToHook(endpoint.slug, "{}");
			expect(response.status).toBe(503);
			expect(response.headers.get("x-hookgo-relay")).toBe("offline");
		}

		// PRD 7: "你离线期间有 3 个 webhook 被拒绝".
		const socket = await connectRelay(device.device_token);
		const hello = await socket.next("relay.hello");
		expect(hello.missed).toHaveLength(1);
		expect(hello.missed[0].endpoint_id).toBe(endpoint.id);
		expect(hello.missed[0].count).toBe(3);
		socket.close();
	});

	it("clears the missed counters once reported", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		await postToHook(endpoint.slug, "{}");

		const first = await connectRelay(device.device_token);
		expect((await first.next("relay.hello")).missed).toHaveLength(1);
		first.close();

		const second = await connectRelay(device.device_token);
		expect((await second.next("relay.hello")).missed).toEqual([]);
		second.close();
	});

	it("returns 504 when the local server never answers", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		const inFlight = postToHook(endpoint.slug, "{}");
		await socket.next("webhook.request"); // received, deliberately unanswered

		const response = await inFlight;
		expect(response.status).toBe(504);
		expect(response.headers.get("x-hookgo-relay")).toBe("timeout");
		socket.close();
	});

	it("returns 502 when the app cannot reach the forwarding target", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		const inFlight = postToHook(endpoint.slug, "{}");
		const request = await socket.next("webhook.request");
		socket.send({
			type: "webhook.error",
			request_id: request.request_id,
			reason: "local_unavailable",
		});

		// Distinct from a 5xx produced *by* localhost, which relays verbatim.
		const response = await inFlight;
		expect(response.status).toBe(502);
		socket.close();
	});
});

describe("relayed response sanitising", () => {
	it("withholds an HTML body but keeps the status code", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		const inFlight = postToHook(endpoint.slug, "{}");
		const request = await socket.next("webhook.request");
		socket.send({
			type: "webhook.response",
			request_id: request.request_id,
			status: 418,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"set-cookie": "session=stolen; Path=/",
			},
			body_b64: b64("<html><body><h1>Sign in to your bank</h1></body></html>"),
		});

		const response = await inFlight;
		// PRD 19.2 #2: never hand renderable content from a user's machine to the
		// public internet, but keep the status the provider needs (PRD 7).
		expect(response.status).toBe(418);
		expect(response.headers.get("content-type")).toContain("text/plain");
		expect(response.headers.get("x-hookgo-body-withheld")).toBe("content_type");
		expect(response.headers.get("set-cookie")).toBe(null);

		const text = await response.text();
		expect(text).not.toContain("<html>");
		expect(text).not.toContain("bank");

		socket.close();
	});

	it("passes JSON, XML and plain text through untouched", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		const cases: [string, string][] = [
			["application/json", '{"ok":true}'],
			["application/problem+json", '{"type":"about:blank"}'],
			["text/plain; charset=utf-8", "ok"],
			["application/xml", "<ok/>"],
		];

		for (const [contentType, body] of cases) {
			const inFlight = postToHook(endpoint.slug, "{}");
			const request = await socket.next("webhook.request");
			socket.send({
				type: "webhook.response",
				request_id: request.request_id,
				status: 200,
				headers: { "content-type": contentType },
				body_b64: b64(body),
			});
			const response = await inFlight;
			expect(response.headers.get("x-hookgo-body-withheld")).toBe(null);
			expect(await response.text()).toBe(body);
		}

		socket.close();
	});
});

describe("hard monthly quota", () => {
	it("refuses with 429 once the free plan's 500 webhooks are used", async () => {
		const device = await registerDevice();
		await env.DB.prepare("UPDATE devices SET plan = 'free' WHERE id = ?")
			.bind(device.device_id)
			.run();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		// Seed the counter rather than sending 500 requests. PRD 16.6 #1 requires a
		// hard ceiling, which is why this counter lives in the Durable Object's
		// SQLite (strongly consistent) rather than in KV.
		const stub = env.RELAY.get(env.RELAY.idFromName(device.device_id));
		await runInDurableObject(stub, (_instance, state) => {
			state.storage.sql.exec(
				`INSERT INTO counters (key, value) VALUES (?, 500)
				 ON CONFLICT(key) DO UPDATE SET value = 500`,
				`month:${monthKey()}`,
			);
		});

		const response = await postToHook(endpoint.slug, "{}");
		expect(response.status).toBe(429);
		expect(response.headers.get("x-hookgo-relay")).toBe("quota_month");
		expect(response.headers.get("retry-after")).toBe("3600");

		socket.close();
	});

	it("reports live usage from the Durable Object", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		const inFlight = postToHook(endpoint.slug, "{}");
		const request = await socket.next("webhook.request");
		socket.send({
			type: "webhook.response",
			request_id: request.request_id,
			status: 200,
			headers: {},
			body_b64: "",
		});
		await inFlight;

		const me = await SELF.fetch(`${BASE}/v1/devices/me`, {
			headers: { authorization: `Bearer ${device.device_token}` },
		});
		const body = await me.json<any>();
		expect(body.result.usage.webhooks).toBe(1);
		expect(body.result.connected).toBe(true);

		socket.close();
	});
});

describe("relay upgrade", () => {
	it("requires a device token", async () => {
		const response = await SELF.fetch(`${BASE}/v1/relay`, {
			headers: { upgrade: "websocket" },
		});
		expect(response.status).toBe(401);
	});

	it("rejects a plain GET without an upgrade header", async () => {
		const device = await registerDevice();
		const response = await SELF.fetch(`${BASE}/v1/relay`, {
			headers: { authorization: `Bearer ${device.device_token}` },
		});
		expect(response.status).toBe(426);
	});

	it("retires an older connection when the app reconnects", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const first = await connectRelay(device.device_token);
		await first.next("relay.hello");

		const closed = new Promise<number>((resolve) => {
			first.ws.addEventListener("close", (event) => resolve(event.code));
		});

		const second = await connectRelay(device.device_token);
		await second.next("relay.hello");
		expect(await closed).toBe(1000);

		// Traffic goes to the new socket.
		const inFlight = postToHook(endpoint.slug, "{}");
		const request = await second.next("webhook.request");
		second.send({
			type: "webhook.response",
			request_id: request.request_id,
			status: 200,
			headers: {},
			body_b64: "",
		});
		expect((await inFlight).status).toBe(200);

		second.close();
	});
});
