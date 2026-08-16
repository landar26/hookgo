import { describe, expect, it } from "vitest";
import {
	createEndpoint,
	postToHook,
	registerDevice,
	STRIPE_HEADERS,
} from "../helpers";

/**
 * PRD 19 — the checks that stop the domain being used as a free reverse proxy.
 * If any of these regress, one Safe Browsing flag takes every user's endpoint
 * down at once, so they are asserted individually.
 */
describe("gateway abuse guards", () => {
	it("returns 404 for an unknown slug", async () => {
		const response = await postToHook("aaaaaaaaaaaaaaaaaaaaaa", "{}");
		expect(response.status).toBe(404);
	});

	it("returns 404 for a malformed slug without touching the database", async () => {
		const response = await postToHook("short", "{}");
		expect(response.status).toBe(404);
	});

	it("serves a plain-text notice to browsers instead of relaying", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await postToHook(endpoint.slug, "", {
			accept:
				"text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,*/*;q=0.8",
			"user-agent":
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
			"sec-fetch-mode": "navigate",
			"sec-fetch-dest": "document",
			"upgrade-insecure-requests": "1",
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/plain");
		expect(response.headers.get("x-hookgo-relay")).toBe("blocked-browser");
		expect(response.headers.get("x-robots-tag")).toContain("noindex");

		const text = await response.text();
		expect(text).not.toContain("<");
		expect(text).toContain("support@hookgo.deeptrans.pro");
	});

	it("blocks on Sec-Fetch-Mode alone, even with a webhook-like Accept", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const response = await postToHook(endpoint.slug, "{}", {
			accept: "*/*",
			"sec-fetch-mode": "navigate",
		});
		expect(response.headers.get("x-hookgo-relay")).toBe("blocked-browser");
	});

	it("does not mistake a real provider for a browser", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		// 503 = reached the relay and found nobody home. Anything labelled
		// blocked-browser here would mean genuine webhooks are being dropped.
		const stripe = await postToHook(endpoint.slug, "{}", STRIPE_HEADERS);
		expect(stripe.status).toBe(503);
		expect(stripe.headers.get("x-hookgo-relay")).toBe("offline");

		// Slack and Shopify send UA strings containing "Mozilla" — the reason the
		// User-Agent is not used as a signal on its own.
		const slack = await postToHook(endpoint.slug, "{}", {
			"content-type": "application/json",
			accept: "*/*",
			"user-agent": "Slackbot 1.0 (+https://api.slack.com/robots)",
			"x-slack-signature": "v0=abc",
		});
		expect(slack.status).toBe(503);

		const shopify = await postToHook(endpoint.slug, "{}", {
			"content-type": "application/json",
			"user-agent":
				"Mozilla/5.0 (compatible; Shopify/1.0; +https://shopify.com/webhooks)",
			"x-shopify-hmac-sha256": "abc=",
		});
		expect(shopify.status).toBe(503);
	});

	it("rejects a body over 1 MB", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const oversized = new Uint8Array(1_048_577).fill(97);
		const response = await postToHook(endpoint.slug, oversized);
		expect(response.status).toBe(413);
	});

	it("accepts a body just under the limit", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		const justUnder = new Uint8Array(1_048_576).fill(97);
		const response = await postToHook(endpoint.slug, justUnder);
		// Offline, but it got past the size check.
		expect(response.status).toBe(503);
	});

	it("rate limits a single endpoint at 60 requests per minute", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		let limited = 0;
		for (let i = 0; i < 75; i++) {
			const response = await postToHook(endpoint.slug, "{}");
			if (response.status === 429) limited++;
		}

		expect(limited).toBeGreaterThan(0);
	});
});
