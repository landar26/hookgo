import { ApiException, fromHono } from "chanfana";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { gateway } from "./gateway";
import { deviceAuth } from "./middleware/auth";
import { INACTIVE_RECLAIM_DAYS, USAGE_RETENTION_MONTHS } from "./plans";
import { AdminDisableEndpoint } from "./endpoints/admin/disableEndpoint";
import { AdminEnableEndpoint } from "./endpoints/admin/enableEndpoint";
import { AdminLookup } from "./endpoints/admin/lookup";
import { AdminOverview } from "./endpoints/admin/overview";
import { ConfigRead } from "./endpoints/config";
import { DeviceMe } from "./endpoints/devices/me";
import { DeviceRegister } from "./endpoints/devices/register";
import { EndpointCreate } from "./endpoints/hooks/create";
import { EndpointDelete } from "./endpoints/hooks/delete";
import { EndpointList } from "./endpoints/hooks/list";
import { EndpointUpdate } from "./endpoints/hooks/update";
import { monthKey } from "./relay/deviceRelay";
import { relayRouter } from "./relay/upgrade";
import type { AppEnv } from "./types";

export { DeviceRelay } from "./relay/deviceRelay";

const app = new Hono<AppEnv>();

app.onError((err, c) => {
	if (err instanceof ApiException) {
		return c.json(
			{ success: false, errors: err.buildResponse() },
			err.status as ContentfulStatusCode,
		);
	}

	console.error("Global error handler caught:", err);

	return c.json(
		{
			success: false,
			errors: [{ code: 7000, message: "Internal Server Error" }],
		},
		500,
	);
});

// ------------------------------------------------------- public webhook gateway
//
// Mounted before the OpenAPI router and outside it: this path accepts arbitrary
// methods, bodies and content types from the public internet, so request
// validation would only get in the way. See src/gateway.ts.
app.route("/", gateway);

// ------------------------------------------------------------------------ auth
//
// Registered per path rather than as a `/v1/*` wildcard: registration and config
// are deliberately unauthenticated (PRD 3.2 — the App has no token yet on first
// launch), and Hono applies prefix middleware to every route beneath it.
// Middleware must also be registered before the routes it guards.
app.use("/v1/relay", deviceAuth);
app.use("/v1/devices/me", deviceAuth);
app.use("/v1/endpoints", deviceAuth);
app.use("/v1/endpoints/*", deviceAuth);

// ------------------------------------------------------------- WebSocket relay
app.route("/v1/relay", relayRouter);

// --------------------------------------------------------------- control plane

const openapi = fromHono(app, {
	// All four of these moved under /v1 back when the marketing site held the
	// root, and they stay there now that the root is a permanent redirect.
	// chanfana registers FOUR routes here, not one (chanfana/dist/index.js
	// createDocsRoutes): docs_url, redoc_url, openapi_url and a .yaml twin
	// derived from openapi_url. Leaving any of them at its default would strand
	// /redocs, /openapi.json or /openapi.yaml outside /v1, where the notFound
	// handler below no longer treats them as API paths — a browser asking for
	// the schema would silently get a 301 to another site instead.
	docs_url: "/v1/docs",
	openapi_url: "/v1/openapi.json", // the .yaml twin follows automatically
	redoc_url: null, // a second copy of the same page; nothing referenced it
	schema: {
		info: {
			title: "hookgo relay API",
			version: "0.1.0",
			description:
				"Control plane for the hookgo desktop app. The relay never stores " +
				"webhook payloads, forwarding targets, provider configuration or " +
				"signing secrets — those live only on the user's Mac.",
		},
		security: [{ bearerAuth: [] }],
	},
});

openapi.registry.registerComponent("securitySchemes", "bearerAuth", {
	type: "http",
	scheme: "bearer",
	description: "The device_token returned by POST /v1/devices/register.",
});

openapi.post("/v1/devices/register", DeviceRegister);
openapi.get("/v1/config", ConfigRead);

openapi.get("/v1/devices/me", DeviceMe);
openapi.post("/v1/endpoints", EndpointCreate);
openapi.get("/v1/endpoints", EndpointList);
openapi.patch("/v1/endpoints/:id", EndpointUpdate);
openapi.delete("/v1/endpoints/:id", EndpointDelete);

// ADMIN_TOKEN-guarded; checked inside each handler rather than as middleware so
// the routes still appear in the schema. Kept on `openapi` deliberately —
// assertAdmin is the control here, not path obscurity, and being in the schema
// is how the console's contract stays documented for free.
openapi.get("/v1/admin/lookup", AdminLookup);
openapi.get("/v1/admin/overview", AdminOverview);
openapi.post("/v1/admin/endpoints/:slug/disable", AdminDisableEndpoint);
openapi.post("/v1/admin/endpoints/:slug/enable", AdminEnableEndpoint);

// ----------------------------------------------------------------- redirect

/** Where the retired marketing site sends its visitors. */
const SITE_REDIRECT = "https://hookgo.waitloom.app";

/**
 * The site that used to own the root is gone.
 *
 * Everything except /admin now runs the Worker first (see wrangler.jsonc), so
 * this handler is what a browser gets for /, for any old marketing URL still in
 * a search index, and for anything else that matched no route.
 *
 * The webhook and control-plane namespaces are excluded deliberately. Their
 * callers are provider backends and the App, not browsers: a 301 would only
 * send them chasing HTML they cannot read, and a plain 404 is the honest answer.
 */
app.notFound((c) => {
	const path = new URL(c.req.url).pathname;

	if (
		path === "/hooks" ||
		path.startsWith("/hooks/") ||
		path.startsWith("/v1/")
	) {
		return c.json(
			{ success: false, errors: [{ code: 7404, message: "Not Found" }] },
			404,
		);
	}

	return c.redirect(SITE_REDIRECT, 301);
});

// --------------------------------------------------------------------- cron

/**
 * Daily housekeeping.
 *
 * The reclamation pass is a cost control, not a cleanup nicety: an endpoint left
 * behind by a user who tried the app once still holds a hibernating WebSocket
 * and a live public URL (PRD 16.6 #2). Endpoints are disabled, never deleted, so
 * the URL already pasted into a provider dashboard survives a one-click restore.
 */
async function scheduled(_event: ScheduledController, env: Env) {
	const now = Date.now();
	const cutoff = now - INACTIVE_RECLAIM_DAYS * 86_400_000;

	const reclaimed = await env.DB.prepare(
		`UPDATE endpoints
		 SET enabled = 0, disabled_at = ?, disabled_reason = 'inactive_30d'
		 WHERE enabled = 1
		   AND COALESCE(last_request_at, created_at) < ?`,
	)
		.bind(now, cutoff)
		.run();

	const retentionCutoff = new Date(now);
	retentionCutoff.setUTCMonth(
		retentionCutoff.getUTCMonth() - USAGE_RETENTION_MONTHS,
	);
	await env.DB.prepare("DELETE FROM usage_months WHERE period < ?")
		.bind(monthKey(retentionCutoff.getTime()))
		.run();

	console.log(
		`cron: reclaimed ${reclaimed.meta.changes ?? 0} inactive endpoint(s)`,
	);
}

export default {
	fetch: app.fetch,
	scheduled,
} satisfies ExportedHandler<Env>;
