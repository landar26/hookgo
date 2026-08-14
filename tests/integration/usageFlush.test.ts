import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { monthKey } from "../../src/relay/deviceRelay";
import {
	b64,
	connectRelay,
	createEndpoint,
	postToHook,
	registerDevice,
} from "../helpers";

async function deliver(socket: any, slug: string, status = 200) {
	const inFlight = postToHook(slug, "{}");
	const request = await socket.next("webhook.request");
	socket.send({
		type: "webhook.response",
		request_id: request.request_id,
		status,
		headers: { "content-type": "application/json" },
		body_b64: b64("{}"),
	});
	return inFlight;
}

/**
 * The Durable Object's SQLite counters are authoritative; D1 only holds a copy
 * flushed by the alarm. That batch is the one write path the request flow never
 * exercises, so it is covered directly.
 */
describe("counter flush to D1", () => {
	it("writes monthly usage and per-endpoint counts on the alarm", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");

		for (let i = 0; i < 3; i++) {
			expect((await deliver(socket, endpoint.slug)).status).toBe(200);
		}

		// Nothing in D1 yet: the hot path must not write to the database.
		const before = await env.DB.prepare(
			"SELECT request_count FROM endpoints WHERE id = ?",
		)
			.bind(endpoint.id)
			.first<{ request_count: number }>();
		expect(before?.request_count).toBe(0);

		const stub = env.RELAY.get(env.RELAY.idFromName(device.device_id));
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		const usage = await env.DB.prepare(
			"SELECT webhooks FROM usage_months WHERE device_id = ? AND period = ?",
		)
			.bind(device.device_id, monthKey())
			.first<{ webhooks: number }>();
		expect(usage?.webhooks).toBe(3);

		const after = await env.DB.prepare(
			"SELECT request_count, last_request_at FROM endpoints WHERE id = ?",
		)
			.bind(endpoint.id)
			.first<{ request_count: number; last_request_at: number }>();
		expect(after?.request_count).toBe(3);
		expect(after?.last_request_at).toBeGreaterThan(0);

		socket.close();
	});

	it("does not double count when the alarm runs twice", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");
		await deliver(socket, endpoint.slug);

		const stub = env.RELAY.get(env.RELAY.idFromName(device.device_id));
		await runDurableObjectAlarm(stub);

		// The dirty set is cleared on success, so a second pass must be a no-op for
		// endpoints.request_count (which is incremented, not overwritten).
		await runInDurableObject(stub, async (instance) => {
			await instance.alarm?.();
		});

		const row = await env.DB.prepare(
			"SELECT request_count FROM endpoints WHERE id = ?",
		)
			.bind(endpoint.id)
			.first<{ request_count: number }>();
		expect(row?.request_count).toBe(1);

		socket.close();
	});

	it("clears the pending set only after flushing, and keeps the quota counter", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		const socket = await connectRelay(device.device_token);
		await socket.next("relay.hello");
		await deliver(socket, endpoint.slug);

		const stub = env.RELAY.get(env.RELAY.idFromName(device.device_id));

		await runInDurableObject(stub, (_instance, state) => {
			const dirty = state.storage.sql
				.exec("SELECT COUNT(*) AS n FROM dirty")
				.toArray()[0] as { n: number };
			expect(dirty.n).toBe(1);
		});

		await runDurableObjectAlarm(stub);

		await runInDurableObject(stub, (_instance, state) => {
			const dirty = state.storage.sql
				.exec("SELECT COUNT(*) AS n FROM dirty")
				.toArray()[0] as { n: number };
			expect(dirty.n).toBe(0);
			// The month counter survives the flush — it is the quota's source of truth.
			const counter = state.storage.sql
				.exec("SELECT value FROM counters WHERE key = ?", `month:${monthKey()}`)
				.toArray()[0] as { value: number };
			expect(counter.value).toBe(1);
		});

		socket.close();
	});
});
