import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/lib/crypto";
import { BASE, registerDevice } from "../helpers";

describe("device registration and auth", () => {
	it("registers anonymously and returns a usable token", async () => {
		const device = await registerDevice();

		expect(device.device_id).toMatch(/^dev_[0-9A-Za-z]{20}$/);
		expect(device.device_token).toMatch(/^dvt_[0-9A-Za-z]{43}$/);
		expect(device.plan).toBe("beta");

		const me = await SELF.fetch(`${BASE}/v1/devices/me`, {
			headers: { authorization: `Bearer ${device.device_token}` },
		});
		expect(me.status).toBe(200);
		const body = await me.json<any>();
		expect(body.result.device_id).toBe(device.device_id);
		expect(body.result.limits.monthly_webhooks).toBe(20_000);
		expect(body.result.connected).toBe(false);
	});

	it("stores only the hash of the token, never the token", async () => {
		const device = await registerDevice();

		const row = await env.DB.prepare("SELECT token_hash FROM devices WHERE id = ?")
			.bind(device.device_id)
			.first<{ token_hash: string }>();

		expect(row?.token_hash).toBe(await sha256Hex(device.device_token));
		expect(row?.token_hash).not.toContain(device.device_token);
	});

	it("rejects a missing or wrong token with 401", async () => {
		const missing = await SELF.fetch(`${BASE}/v1/devices/me`);
		expect(missing.status).toBe(401);

		const wrong = await SELF.fetch(`${BASE}/v1/devices/me`, {
			headers: { authorization: "Bearer dvt_not-a-real-token" },
		});
		expect(wrong.status).toBe(401);
	});

	it("refuses a disabled device with 403", async () => {
		const device = await registerDevice();
		await env.DB.prepare("UPDATE devices SET disabled_at = ? WHERE id = ?")
			.bind(Date.now(), device.device_id)
			.run();

		const response = await SELF.fetch(`${BASE}/v1/devices/me`, {
			headers: { authorization: `Bearer ${device.device_token}` },
		});
		expect(response.status).toBe(403);
	});

	it("serves unauthenticated bootstrap config", async () => {
		const response = await SELF.fetch(`${BASE}/v1/config`);
		expect(response.status).toBe(200);
		const body = await response.json<any>();
		expect(body.result.public_host).toBe("hooks.test.local");
		expect(body.result.relay_url).toBe("wss://hooks.test.local/v1/relay");
		expect(body.result.hook_url_template).toBe(
			"https://hooks.test.local/hooks/{slug}",
		);
		expect(body.result.fallback_hosts).toEqual([]);
	});

	it("rate limits registration per source IP", async () => {
		const ip = crypto.randomUUID();
		const attempt = () =>
			SELF.fetch(`${BASE}/v1/devices/register`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"cf-connecting-ip": ip,
				},
				body: JSON.stringify({}),
			});

		const statuses: number[] = [];
		for (let i = 0; i < 8; i++) statuses.push((await attempt()).status);

		// 5 per minute; the tail must be refused rather than minting identities.
		expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
		expect(statuses).toContain(429);
	});
});
