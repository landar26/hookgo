import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BASE, createEndpoint, postToHook, registerDevice } from "../helpers";

/**
 * Guards the static-assets configuration in wrangler.jsonc.
 *
 * The marketing site and the Worker share one hostname, so the asset router now
 * sits in front of every request. Two things have to stay true: the site is
 * reachable at the paths it claims, and it has NOT taken over any path the
 * Worker owns. The second half is the one that matters — see the navigation
 * case below.
 */
describe("site routing", () => {
	it("serves the landing page at the root", async () => {
		const response = await SELF.fetch(`${BASE}/`);

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/html");
		expect(await response.text()).toContain("proves it");
	});

	it("serves the Chinese site with reciprocal language links", async () => {
		const chinese = await SELF.fetch(`${BASE}/zh/`);
		expect(chinese.status).toBe(200);
		expect(chinese.headers.get("content-type")).toContain("text/html");
		const zhHtml = await chinese.text();
		expect(zhHtml).toContain('lang="zh-CN"');
		expect(zhHtml).toContain('href="/" lang="en"');
		expect(zhHtml).toContain("support@hookgo.deeptrans.pro");

		const english = await SELF.fetch(`${BASE}/`);
		expect(await english.text()).toContain('href="/zh/" lang="zh-CN"');
	});

	it("serves the 404 page for an unknown path", async () => {
		const response = await SELF.fetch(`${BASE}/definitely-not-a-page`);

		expect(response.status).toBe(404);
		expect(await response.text()).toContain("Not found");
	});

	/**
	 * THE critical case.
	 *
	 * compatibility_date is past 2025-04-01, so
	 * `assets_navigation_prefers_asset_serving` is on: a request carrying
	 * Sec-Fetch-Mode: navigate that matches no asset would be answered by the
	 * asset layer's not_found_handling BEFORE the Worker ever runs. That would
	 * silently delete browserNotice() (PRD 19.2 #1) and start serving renderable
	 * HTML inside the webhook namespace (19.2 #2) — and one Safe Browsing flag
	 * on this domain kills every user's endpoint at once (19.1).
	 *
	 * The `run_worker_first: ["/hooks/*", "/v1/*"]` array is what prevents it.
	 * If this test returns HTML, that setting is not in effect. Do not "fix" the
	 * test; fix the config.
	 *
	 * gatewayGuards.test.ts covers the same guard for POST. Real browsers
	 * navigate with GET, which is the shape the asset router actually inspects,
	 * hence this one.
	 */
	it("still blocks a GET browser navigation to a hook", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await SELF.fetch(`${BASE}/hooks/${endpoint.slug}`, {
			headers: {
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
				accept: "text/html,application/xhtml+xml",
			},
		});

		expect(response.headers.get("content-type")).toContain("text/plain");
		expect(response.headers.get("x-hookgo-relay")).toBe("blocked-browser");
		expect(await response.text()).not.toContain("<html");
	});

	it("still reaches the gateway for a real webhook POST", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		// 503 = the desktop app is offline, which means the request travelled the
		// whole way to the gateway rather than being answered by an asset.
		expect((await postToHook(endpoint.slug, "{}")).status).toBe(503);
	});

	it("serves the OpenAPI docs and schema under /v1", async () => {
		const docs = await SELF.fetch(`${BASE}/v1/docs`);
		expect(docs.status).toBe(200);
		expect(docs.headers.get("content-type")).toContain("text/html");
		expect((await docs.text()).toLowerCase()).toContain("swagger");

		const schema = await SELF.fetch(`${BASE}/v1/openapi.json`);
		expect(schema.status).toBe(200);
		const body = await schema.json<{ paths: Record<string, unknown> }>();
		expect(Object.keys(body.paths)).toContain("/v1/endpoints");
	});

	/**
	 * The console shell is world-readable by design — a paste-token model needs
	 * the page to load before any credential exists. What must never be true is
	 * a secret baked into it.
	 *
	 * Note the canonical path is /admin/ WITH the trailing slash: admin/index.html
	 * is a directory index, so auto-trailing-slash redirects /admin -> /admin/,
	 * not the other way round.
	 */
	it("serves the admin shell without embedding any credential", async () => {
		const redirect = await SELF.fetch(`${BASE}/admin`, { redirect: "manual" });
		expect(redirect.status).toBe(307);
		expect(redirect.headers.get("location")).toBe("/admin/");

		const response = await SELF.fetch(`${BASE}/admin/`);
		expect(response.status).toBe(200);

		// Cloudflare applies every matching _headers rule. A previous /* CSP used
		// default-src 'none' without a script-src override; combined with the
		// /admin/* policy it silently blocked admin.js, leaving the Enter button
		// inert even though both the page and API returned 200. Every effective
		// policy must therefore permit the console's same-origin script.
		const csp = response.headers.get("content-security-policy");
		expect(csp).not.toBeNull();
		const policies = csp!.split(/,\s*(?=default-src)/);
		expect(policies.every((policy) => policy.includes("script-src 'self'"))).toBe(true);

		const script = await SELF.fetch(`${BASE}/admin/admin.js`);
		expect(script.status).toBe(200);
		expect(script.headers.get("content-type")).toContain("javascript");

		const html = await response.text();
		expect(html).toContain("ADMIN_TOKEN");
		expect(html).not.toContain("test-admin-token");
	});

	/** redoc_url: null took effect and did not leak into the site's namespace. */
	it("no longer serves chanfana's routes at the root", async () => {
		expect((await SELF.fetch(`${BASE}/redocs`)).status).toBe(404);
		expect((await SELF.fetch(`${BASE}/openapi.json`)).status).toBe(404);
	});
});
