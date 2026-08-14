import { Hono } from "hono";
import { planLimits } from "../plans";
import type { AppEnv } from "../types";

export const relayRouter = new Hono<AppEnv>();

/**
 * WebSocket upgrade for the desktop App. Deliberately a plain Hono route rather
 * than a chanfana OpenAPIRoute — a 101 response is outside what the OpenAPI
 * layer models, and the body/validation machinery has nothing to do here.
 *
 * Auth is the same `Authorization: Bearer <device_token>` header used by the
 * REST API. The token is *not* accepted in the query string: query strings end
 * up in access logs and proxy history, and this token is the device's only
 * credential.
 */
relayRouter.get("/", async (c) => {
	if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
		return c.json(
			{
				success: false,
				errors: [{ code: 4260, message: "Expected a WebSocket upgrade" }],
			},
			426,
		);
	}

	const device = c.get("device");
	const limits = planLimits(device.plan);

	const target = new URL("https://relay.internal/connect");
	target.searchParams.set("device_id", device.id);
	target.searchParams.set("plan", device.plan);
	target.searchParams.set("monthly_limit", String(limits.monthlyWebhooks));
	const appVersion = c.req.header("x-hookgo-app-version");
	if (appVersion) target.searchParams.set("app_version", appVersion);

	const stub = c.env.RELAY.get(c.env.RELAY.idFromName(device.id));
	return stub.fetch(new Request(target, c.req.raw));
});
