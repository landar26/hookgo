import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BASE, createEndpoint, postToHook, registerDevice } from "../helpers";

describe("endpoint management", () => {
	it("creates an endpoint with a high-entropy slug and public URL", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token, "Stripe Dev");

		// PRD 19.2 #4: 22 chars of base62, not an enumerable counter.
		expect(endpoint.slug).toMatch(/^[0-9A-Za-z]{22}$/);
		expect(endpoint.url).toBe(`https://hooks.test.local/hooks/${endpoint.slug}`);
		expect(endpoint.enabled).toBe(true);
	});

	it("never stores the forwarding target, provider or secret", async () => {
		const device = await registerDevice();
		await createEndpoint(device.device_token);

		const columns = await env.DB.prepare(
			"SELECT name FROM pragma_table_info('endpoints')",
		).all<{ name: string }>();
		const names = columns.results.map((row) => row.name);

		// PRD 18.4: the server may only ever know slug -> device.
		expect(names).not.toContain("forward_to");
		expect(names).not.toContain("provider");
		expect(names).not.toContain("signing_secret");
	});

	it("lists only the calling device's endpoints", async () => {
		const a = await registerDevice();
		const b = await registerDevice();
		const own = await createEndpoint(a.device_token, "mine");
		await createEndpoint(b.device_token, "theirs");

		const response = await SELF.fetch(`${BASE}/v1/endpoints`, {
			headers: { authorization: `Bearer ${a.device_token}` },
		});
		const body = await response.json<any>();

		expect(body.result).toHaveLength(1);
		expect(body.result[0].id).toBe(own.id);
	});

	it("enforces the plan's endpoint ceiling", async () => {
		const device = await registerDevice();
		await env.DB.prepare("UPDATE devices SET plan = 'free' WHERE id = ?")
			.bind(device.device_id)
			.run();

		await createEndpoint(device.device_token, "first");
		await createEndpoint(device.device_token, "second");
		await createEndpoint(device.device_token, "third");

		const fourth = await SELF.fetch(`${BASE}/v1/endpoints`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${device.device_token}`,
			},
			body: JSON.stringify({ label: "fourth" }),
		});

		expect(fourth.status).toBe(402);
	});

	it("cannot touch another device's endpoint", async () => {
		const a = await registerDevice();
		const b = await registerDevice();
		const target = await createEndpoint(a.device_token);

		const patched = await SELF.fetch(`${BASE}/v1/endpoints/${target.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${b.device_token}`,
			},
			body: JSON.stringify({ enabled: false }),
		});
		expect(patched.status).toBe(404);

		const deleted = await SELF.fetch(`${BASE}/v1/endpoints/${target.id}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${b.device_token}` },
		});
		expect(deleted.status).toBe(404);
	});

	it("disables and re-enables an endpoint, keeping its slug", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const disable = async (enabled: boolean) =>
			SELF.fetch(`${BASE}/v1/endpoints/${endpoint.id}`, {
				method: "PATCH",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${device.device_token}`,
				},
				body: JSON.stringify({ enabled }),
			});

		const off = await (await disable(false)).json<any>();
		expect(off.result.enabled).toBe(false);
		expect(off.result.disabled_reason).toBe("user");
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(403);

		const on = await (await disable(true)).json<any>();
		expect(on.result.enabled).toBe(true);
		expect(on.result.disabled_reason).toBe(null);
		// Same slug: a URL already pasted into a provider dashboard keeps working.
		expect(on.result.slug).toBe(endpoint.slug);
		// 503 (offline) rather than 403 proves it is routable again.
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(503);
	});

	it("stops routing a deleted endpoint immediately", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(503);

		const deleted = await SELF.fetch(`${BASE}/v1/endpoints/${endpoint.id}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${device.device_token}` },
		});
		expect(deleted.status).toBe(200);

		// The edge cache must be invalidated on delete, not left to expire.
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(404);
	});
});

describe("abuse kill switch", () => {
	it("disables an endpoint by slug with the admin token", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await SELF.fetch(
			`${BASE}/v1/admin/endpoints/${endpoint.slug}/disable`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer test-admin-token",
				},
				body: JSON.stringify({ reason: "abuse" }),
			},
		);
		expect(response.status).toBe(200);

		// Effective at once (PRD 19.2 #6 asks for five minutes; this is seconds).
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(403);
	});

	it("refuses admin calls without the token", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await SELF.fetch(
			`${BASE}/v1/admin/endpoints/${endpoint.slug}/disable`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${device.device_token}`,
				},
				body: JSON.stringify({ reason: "abuse" }),
			},
		);
		expect(response.status).toBe(401);
	});
});
