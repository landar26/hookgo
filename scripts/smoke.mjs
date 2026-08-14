#!/usr/bin/env node
/**
 * End-to-end check of the full PRD 6/7 chain against a running `wrangler dev`:
 *
 *   this script (as provider)  ->  Worker gateway
 *                              ->  DeviceRelay Durable Object
 *                              ->  WebSocket
 *                              ->  this script (as the desktop app)
 *                              ->  a real localhost HTTP server
 *                              ->  response back along the same path
 *
 * Usage:
 *   npx wrangler dev            # in one terminal
 *   node scripts/smoke.mjs      # in another
 *
 * Optional: node scripts/smoke.mjs http://127.0.0.1:8787
 */

import http from "node:http";

const BASE = (process.argv[2] ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const LOCAL_PORT = 38080;

let passed = 0;
let failed = 0;

function check(label, condition, detail = "") {
	if (condition) {
		passed++;
		console.log(`  ✓ ${label}`);
	} else {
		failed++;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

function section(title) {
	console.log(`\n${title}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function json(path, options = {}) {
	const response = await fetch(`${BASE}${path}`, options);
	const text = await response.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		body = { raw: text };
	}
	return { status: response.status, body, headers: response.headers };
}

// --------------------------------------------------- stand-in for localhost:3000

/**
 * The user's own server. Deliberately a real socket rather than a mock: the point
 * of the exercise is that the relay never sees or alters these bytes.
 */
function startLocalServer() {
	const seen = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			seen.push({ headers: req.headers, body });

			if (req.url === "/html") {
				res.writeHead(200, {
					"content-type": "text/html; charset=utf-8",
					"set-cookie": "session=leak; Path=/",
				});
				res.end("<html><body>phishing</body></html>");
				return;
			}

			res.writeHead(201, { "content-type": "application/json" });
			res.end(JSON.stringify({ received: body.length }));
		});
	});
	return new Promise((resolve) => {
		server.listen(LOCAL_PORT, () => resolve({ server, seen }));
	});
}

// ------------------------------------------------- stand-in for the desktop app

/** Opens the relay socket and forwards every webhook to the local server. */
function startFakeApp(token) {
	const socket = new WebSocket(`${BASE.replace(/^http/, "ws")}/v1/relay`, {
		headers: {
			authorization: `Bearer ${token}`,
			"x-hookgo-app-version": "smoke",
		},
	});

	const inbox = [];
	const waiters = [];

	socket.addEventListener("message", async (event) => {
		const message = JSON.parse(event.data);

		const index = waiters.findIndex(
			(w) => w.type === undefined || w.type === message.type,
		);
		if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
		else inbox.push(message);

		if (message.type !== "webhook.request") return;

		// Forward to localhost exactly as the App would, preserving raw bytes.
		const body = Buffer.from(message.body_b64, "base64");
		const headers = { ...message.headers };
		delete headers["content-length"];

		try {
			const forwarded = await fetch(
				`http://127.0.0.1:${LOCAL_PORT}${message.headers["x-smoke-local-path"] ?? "/webhook"}`,
				{ method: message.method, headers, body: body.length ? body : undefined },
			);
			const responseBody = Buffer.from(await forwarded.arrayBuffer());
			const responseHeaders = {};
			forwarded.headers.forEach((value, key) => {
				responseHeaders[key] = value;
			});
			socket.send(
				JSON.stringify({
					type: "webhook.response",
					request_id: message.request_id,
					status: forwarded.status,
					headers: responseHeaders,
					body_b64: responseBody.toString("base64"),
					body_encoding: "base64",
				}),
			);
		} catch (err) {
			socket.send(
				JSON.stringify({
					type: "webhook.error",
					request_id: message.request_id,
					reason: "local_unavailable",
					message: String(err),
				}),
			);
		}
	});

	const ready = new Promise((resolve, reject) => {
		socket.addEventListener("open", () => resolve());
		socket.addEventListener("error", () =>
			reject(new Error("relay socket failed to open")),
		);
	});

	return {
		socket,
		ready,
		next(type, timeoutMs = 8000) {
			const index = inbox.findIndex((m) => type === undefined || m.type === type);
			if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error(`timed out waiting for ${type}`)),
					timeoutMs,
				);
				waiters.push({
					type,
					resolve: (value) => {
						clearTimeout(timer);
						resolve(value);
					},
				});
			});
		},
		close() {
			return new Promise((resolve) => {
				socket.addEventListener("close", () => resolve());
				socket.close(1000, "smoke done");
			});
		},
	};
}

// ---------------------------------------------------------------------- the run

async function main() {
	console.log(`hookgo relay smoke test against ${BASE}`);

	const config = await json("/v1/config");
	if (config.status !== 200) {
		console.error(
			`\nCannot reach ${BASE}/v1/config (status ${config.status}). ` +
				`Is \`npx wrangler dev\` running?`,
		);
		process.exit(1);
	}

	section("bootstrap");
	check("GET /v1/config", config.status === 200);
	console.log(`    public_host = ${config.body.result.public_host}`);

	const registered = await json("/v1/devices/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ platform: "macos", app_version: "smoke" }),
	});
	check("POST /v1/devices/register", registered.status === 200);
	const token = registered.body.result?.device_token;
	if (!token) {
		console.error("no device token returned; aborting");
		process.exit(1);
	}
	check("token is returned once, in the register response", /^dvt_/.test(token));

	const created = await json("/v1/endpoints", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ label: "smoke" }),
	});
	check("POST /v1/endpoints", created.status === 200);
	const slug = created.body.result?.slug;
	check("slug is 22 chars of base62", /^[0-9A-Za-z]{22}$/.test(slug ?? ""));
	console.log(`    public url  = ${created.body.result?.url}`);

	const hookUrl = `${BASE}/hooks/${slug}`;

	// ------------------------------------------------------------- offline first
	section("offline behaviour (PRD 7)");
	for (let i = 0; i < 3; i++) {
		const response = await fetch(hookUrl, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": "Stripe/1.0" },
			body: "{}",
		});
		if (i === 0) {
			check(
				"503 while the app is offline",
				response.status === 503,
				`got ${response.status}`,
			);
			check(
				"x-hookgo-relay: offline",
				response.headers.get("x-hookgo-relay") === "offline",
			);
		}
	}

	// ------------------------------------------------------------------ guards
	section("abuse guards (PRD 19.2)");
	const browserProbe = await fetch(hookUrl, {
		headers: {
			accept: "text/html,application/xhtml+xml",
			"sec-fetch-mode": "navigate",
			"user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
		},
	});
	check(
		"browser probe served a plain-text notice, not relayed",
		browserProbe.headers.get("x-hookgo-relay") === "blocked-browser" &&
			(browserProbe.headers.get("content-type") ?? "").includes("text/plain"),
	);

	const oversized = await fetch(hookUrl, {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body: Buffer.alloc(1_048_577, 0x61),
	});
	check("1 MB + 1 byte rejected with 413", oversized.status === 413);

	const unknown = await fetch(`${BASE}/hooks/aaaaaaaaaaaaaaaaaaaaaa`, {
		method: "POST",
		body: "{}",
	});
	check("unknown slug rejected with 404", unknown.status === 404);

	// ------------------------------------------------------------------- online
	const { server, seen } = await startLocalServer();
	const app = startFakeApp(token);
	await app.ready;

	const hello = await app.next("relay.hello");
	section("relay handshake");
	check("relay.hello received", hello.type === "relay.hello");
	check(
		"missed webhooks reported on reconnect",
		hello.missed.length === 1 && hello.missed[0].count === 3,
		`missed = ${JSON.stringify(hello.missed)}`,
	);
	check(
		"usage and plan ceiling reported",
		typeof hello.usage?.monthly_limit === "number",
	);

	section("round trip (PRD 6)");
	// Bytes chosen to break any protocol that treats the body as a JSON string:
	// multi-byte UTF-8, a CRLF, and two bytes that are not valid UTF-8.
	const rawBody = Buffer.from([
		0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x92,
		0xb0, 0x0d, 0x0a, 0xff, 0xfe, 0x22, 0x7d,
	]);

	const delivered = await fetch(hookUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)",
			"stripe-signature": "t=1755172302,v1=deadbeef",
		},
		body: rawBody,
	});

	check(
		"localhost's 201 relayed verbatim, not a fixed 200",
		delivered.status === 201,
		`got ${delivered.status}`,
	);
	check(
		"response body relayed",
		JSON.parse(await delivered.text()).received === rawBody.length,
	);

	const arrived = seen.at(-1);
	check(
		"body arrived at localhost byte for byte",
		arrived !== undefined && Buffer.compare(arrived.body, rawBody) === 0,
	);
	check(
		"signature header survived the relay",
		arrived?.headers["stripe-signature"] === "t=1755172302,v1=deadbeef",
	);

	section("response sanitising (PRD 19.2 #2)");
	const htmlResponse = await fetch(hookUrl, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"user-agent": "Stripe/1.0",
			"x-smoke-local-path": "/html",
		},
		body: "{}",
	});
	const htmlText = await htmlResponse.text();
	check(
		"status from localhost preserved",
		htmlResponse.status === 200,
		`got ${htmlResponse.status}`,
	);
	check(
		"HTML body withheld",
		htmlResponse.headers.get("x-hookgo-body-withheld") === "content_type" &&
			!htmlText.includes("phishing"),
	);
	check("set-cookie stripped", htmlResponse.headers.get("set-cookie") === null);

	section("usage accounting");
	const me = await json("/v1/devices/me", {
		headers: { authorization: `Bearer ${token}` },
	});
	check("GET /v1/devices/me", me.status === 200);
	check("app reported as connected", me.body.result?.connected === true);
	check(
		"delivered webhooks counted",
		me.body.result?.usage?.webhooks >= 2,
		`usage = ${JSON.stringify(me.body.result?.usage)}`,
	);

	await app.close();
	await sleep(300);
	server.close();

	section(`${passed} passed, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error("\nsmoke test crashed:", err);
	process.exit(1);
});
