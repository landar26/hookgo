import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BASE, createEndpoint, postToHook, registerDevice } from "../helpers";

/**
 * The admin surface is guarded by one static shared secret (assertAdmin), so
 * every route gets both halves: it works with the token, and it refuses without
 * it. A device token is used for the negative case rather than no header at
 * all — a valid credential for the wrong audience is the failure mode that
 * actually matters.
 */
const ADMIN = { authorization: "Bearer test-admin-token" };

interface Envelope<T> {
	success: boolean;
	result: T;
}

function adminFetch(path: string, init: RequestInit = {}) {
	return SELF.fetch(`${BASE}${path}`, {
		...init,
		headers: { ...ADMIN, ...(init.headers ?? {}) },
	});
}

describe("admin lookup", () => {
	it("resolves a bare slug to the endpoint and its device", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token, "Stripe Dev");

		const response = await adminFetch(`/v1/admin/lookup?q=${endpoint.slug}`);
		expect(response.status).toBe(200);

		const body = await response.json<Envelope<any>>();
		expect(body.result.kind).toBe("slug");
		expect(body.result.endpoint.slug).toBe(endpoint.slug);
		expect(body.result.endpoint.label).toBe("Stripe Dev");
		expect(body.result.device.id).toBe(device.device_id);
	});

	/**
	 * The actual input shape: an abuse report contains a URL, usually with
	 * whatever query string the reporter's mail client left on it.
	 */
	it("resolves a full hooks URL with a query string", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const url = encodeURIComponent(
			`https://hooks.example.com/hooks/${endpoint.slug}?utm=mail`,
		);
		const body = await (
			await adminFetch(`/v1/admin/lookup?q=${url}`)
		).json<Envelope<any>>();

		expect(body.result.kind).toBe("slug");
		expect(body.result.endpoint.slug).toBe(endpoint.slug);
	});

	it("resolves an endpoint id and a device id", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const byEndpoint = await (
			await adminFetch(`/v1/admin/lookup?q=${endpoint.id}`)
		).json<Envelope<any>>();
		expect(byEndpoint.result.kind).toBe("endpoint_id");
		expect(byEndpoint.result.endpoint.slug).toBe(endpoint.slug);

		const byDevice = await (
			await adminFetch(`/v1/admin/lookup?q=${device.device_id}`)
		).json<Envelope<any>>();
		expect(byDevice.result.kind).toBe("device_id");
		expect(byDevice.result.endpoint).toBeNull();
		expect(byDevice.result.device.id).toBe(device.device_id);
	});

	/**
	 * Disabling only the reported slug leaves the device's other endpoints
	 * running, so the siblings are what make a takedown complete.
	 */
	it("returns every endpoint the same device owns", async () => {
		const device = await registerDevice();
		const first = await createEndpoint(device.device_token, "one");
		const second = await createEndpoint(device.device_token, "two");

		const body = await (
			await adminFetch(`/v1/admin/lookup?q=${first.slug}`)
		).json<Envelope<any>>();

		const slugs = body.result.sibling_endpoints.map((e: any) => e.slug);
		expect(slugs).toContain(first.slug);
		expect(slugs).toContain(second.slug);
	});

	it("answers 200 with nulls for an unknown identifier", async () => {
		const response = await adminFetch("/v1/admin/lookup?q=not-a-real-thing");

		// A typo in a pasted report must not look like a server error.
		expect(response.status).toBe(200);
		const body = await response.json<Envelope<any>>();
		expect(body.result.kind).toBe("unknown");
		expect(body.result.endpoint).toBeNull();
		expect(body.result.device).toBeNull();
	});

	it("refuses a device token", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await SELF.fetch(
			`${BASE}/v1/admin/lookup?q=${endpoint.slug}`,
			{ headers: { authorization: `Bearer ${device.device_token}` } },
		);
		expect(response.status).toBe(401);
	});
});

describe("admin enable", () => {
	/**
	 * 503 (offline) rather than 403 (disabled) is the assertion that matters:
	 * it proves the slug is routable again, not merely that a column flipped.
	 */
	it("restores routing after a disable", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		await adminFetch(`/v1/admin/endpoints/${endpoint.slug}/disable`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason: "abuse" }),
		});
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(403);

		const response = await adminFetch(
			`/v1/admin/endpoints/${endpoint.slug}/enable`,
			{ method: "POST" },
		);
		expect(response.status).toBe(200);

		const body = await response.json<Envelope<any>>();
		expect(body.result.device_disabled).toBe(false);
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(503);
	});

	it("clears disabled_reason so a reclaimed endpoint looks untouched", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		await env.DB.prepare(
			`UPDATE endpoints SET enabled = 0, disabled_at = ?, disabled_reason = 'inactive_30d'
			 WHERE slug = ?`,
		)
			.bind(Date.now(), endpoint.slug)
			.run();

		await adminFetch(`/v1/admin/endpoints/${endpoint.slug}/enable`, {
			method: "POST",
		});

		const row = await env.DB.prepare(
			"SELECT enabled, disabled_at, disabled_reason FROM endpoints WHERE slug = ?",
		)
			.bind(endpoint.slug)
			.first<{
				enabled: number;
				disabled_at: number | null;
				disabled_reason: string | null;
			}>();

		expect(row?.enabled).toBe(1);
		expect(row?.disabled_at).toBeNull();
		expect(row?.disabled_reason).toBeNull();
	});

	/**
	 * The gateway rejects on the device before it looks at the endpoint, so a
	 * restore here cannot take effect. The flag is what lets the console say so
	 * instead of leaving the operator to think the button is broken.
	 */
	it("reports when the owning device is itself disabled", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		await env.DB.prepare("UPDATE devices SET disabled_at = ? WHERE id = ?")
			.bind(Date.now(), device.device_id)
			.run();

		const body = await (
			await adminFetch(`/v1/admin/endpoints/${endpoint.slug}/enable`, {
				method: "POST",
			})
		).json<Envelope<any>>();

		expect(body.result.device_disabled).toBe(true);
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(403);
	});

	it("404s on an unknown slug", async () => {
		const response = await adminFetch(
			"/v1/admin/endpoints/AAAAAAAAAAAAAAAAAAAAAA/enable",
			{ method: "POST" },
		);
		expect(response.status).toBe(404);
	});

	it("refuses a device token", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await SELF.fetch(
			`${BASE}/v1/admin/endpoints/${endpoint.slug}/enable`,
			{
				method: "POST",
				headers: { authorization: `Bearer ${device.device_token}` },
			},
		);
		expect(response.status).toBe(401);
	});
});

describe("admin overview", () => {
	it("counts devices and endpoints", async () => {
		const device = await registerDevice();
		await createEndpoint(device.device_token);

		const body = await (
			await adminFetch("/v1/admin/overview")
		).json<Envelope<any>>();

		expect(body.result.devices.devices).toBeGreaterThan(0);
		expect(body.result.endpoints.endpoints).toBeGreaterThan(0);
		// A freshly created endpoint has never been hit — this is the direct
		// measurement of whether PRD 21's 60-second onboarding works.
		expect(body.result.endpoints.never_used).toBeGreaterThan(0);
		expect(body.result.period).toMatch(/^\d{4}-\d{2}$/);
	});

	it("buckets signups by real months, not 1970", async () => {
		await registerDevice();

		const body = await (
			await adminFetch("/v1/admin/overview")
		).json<Envelope<any>>();

		expect(body.result.signups_by_month.length).toBeGreaterThan(0);
		for (const row of body.result.signups_by_month) {
			expect(row.period).toMatch(/^\d{4}-\d{2}$/);
			expect(row.period.startsWith("1970")).toBe(false);
		}
	});

	/** Guards against someone later "helpfully" filling this with a number. */
	it("reports its own caveats", async () => {
		const body = await (
			await adminFetch("/v1/admin/overview")
		).json<Envelope<any>>();

		expect(body.result.caveats.cost_revenue_ratio).toBeNull();
		expect(body.result.caveats.heavy_is_device_level).toBe(true);
		expect(body.result.caveats.staleness_seconds).toBe(60);
	});

	it("refuses a device token", async () => {
		const device = await registerDevice();

		const response = await SELF.fetch(`${BASE}/v1/admin/overview`, {
			headers: { authorization: `Bearer ${device.device_token}` },
		});
		expect(response.status).toBe(401);
	});
});
