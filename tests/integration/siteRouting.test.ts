import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BASE, createEndpoint, postToHook, registerDevice } from "../helpers";

/**
 * Guards the static-assets configuration in wrangler.jsonc.
 *
 * The marketing site that used to share this hostname is gone. What replaced it
 * is a single invariant: the Worker owns every path except /admin, and anything
 * it does not recognise is a permanent redirect to the new site. Two things have
 * to stay true — the redirect really is the Worker's answer and not an asset,
 * and the console is still reachable underneath it.
 */

/** Must match SITE_REDIRECT in src/index.ts. */
const REDIRECT = "https://hookgo.waitloom.app";

describe("site routing", () => {
	it("redirects the root to the new site", async () => {
		const response = await SELF.fetch(`${BASE}/`, { redirect: "manual" });

		expect(response.status).toBe(301);
		expect(response.headers.get("location")).toBe(REDIRECT);
	});

	/**
	 * These are still in search indexes and in links people saved. Every one of
	 * them has to land somewhere, not 404.
	 */
	it("redirects every retired site path", async () => {
		for (const path of [
			"/pricing",
			"/privacy",
			"/abuse",
			"/thanks",
			"/zh/",
			"/zh/pricing",
			"/zh/privacy",
			"/robots.txt",
			"/sitemap.xml",
		]) {
			const response = await SELF.fetch(`${BASE}${path}`, {
				redirect: "manual",
			});

			expect.soft(response.status, path).toBe(301);
			expect.soft(response.headers.get("location"), path).toBe(REDIRECT);
		}
	});

	it("redirects an unknown path", async () => {
		const response = await SELF.fetch(`${BASE}/definitely-not-a-page`, {
			redirect: "manual",
		});

		expect(response.status).toBe(301);
		expect(response.headers.get("location")).toBe(REDIRECT);
	});

	/**
	 * The waiting-list form went with the site, and so did its endpoint. A 301
	 * here would be worse than a 404: an old bookmarked form would appear to
	 * succeed by following the redirect off-site.
	 */
	it("no longer accepts a waiting-list submission", async () => {
		const response = await SELF.fetch(`${BASE}/v1/waitlist`, {
			method: "POST",
			redirect: "manual",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ email: "routing@example.com" }).toString(),
		});

		expect(response.status).toBe(404);
	});

	/** Same rule for the console's side of it. */
	it("no longer serves the admin waiting-list endpoint", async () => {
		const response = await SELF.fetch(`${BASE}/v1/admin/waitlist`, {
			redirect: "manual",
		});

		expect(response.status).toBe(404);
	});

	/**
	 * THE critical case.
	 *
	 * compatibility_date is past 2025-04-01, so
	 * `assets_navigation_prefers_asset_serving` is on: a request carrying
	 * Sec-Fetch-Mode: navigate that matched no asset would be answered by the
	 * asset layer BEFORE the Worker ever runs. That would silently delete
	 * browserNotice() (PRD 19.2 #1) and start serving renderable HTML inside the
	 * webhook namespace (19.2 #2) — and one Safe Browsing flag on this domain
	 * kills every user's endpoint at once (19.1).
	 *
	 * `run_worker_first: ["/*", "!/admin", "!/admin/*"]` is what prevents it.
	 * If this test returns HTML or a redirect, that setting is not in effect.
	 * Do not "fix" the test; fix the config.
	 *
	 * gatewayGuards.test.ts covers the same guard for POST. Real browsers
	 * navigate with GET, which is the shape the asset router actually inspects,
	 * hence this one.
	 */
	it("still blocks a GET browser navigation to a hook", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await SELF.fetch(`${BASE}/hooks/${endpoint.slug}`, {
			redirect: "manual",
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

	/**
	 * The catch-all must not reach into the webhook namespace either. A provider
	 * backend that gets a 301 would chase it to a host that knows nothing about
	 * the delivery; a 404 tells it the truth.
	 */
	it("answers the bare /hooks path with a 404, not the redirect", async () => {
		const response = await SELF.fetch(`${BASE}/hooks`, { redirect: "manual" });

		expect(response.status).toBe(404);
	});

	it("still reaches the gateway for a real webhook POST", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		// 503 = the desktop app is offline, which means the request travelled the
		// whole way to the gateway rather than being redirected or answered by an
		// asset.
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
	 * is a directory index, so auto-trailing-slash redirects /admin -> /admin/.
	 * That redirect comes from the asset layer, which is why "!/admin" has to sit
	 * in run_worker_first alongside "!/admin/*" — without it the slashless form
	 * would fall through to the Worker and be swallowed by the 301 above.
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

	/** redoc_url: null took effect; the defaults never got left outside /v1. */
	it("does not serve chanfana's routes at the root", async () => {
		for (const path of ["/redocs", "/openapi.json"]) {
			const response = await SELF.fetch(`${BASE}${path}`, {
				redirect: "manual",
			});

			expect.soft(response.status, path).toBe(301);
		}
	});
});
