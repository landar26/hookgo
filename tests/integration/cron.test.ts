import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { createEndpoint, postToHook, registerDevice } from "../helpers";

const DAY = 86_400_000;

async function runCron() {
	const ctx = createExecutionContext();
	await worker.scheduled?.(
		{ cron: "0 3 * * *", scheduledTime: Date.now(), noRetry: () => {} } as any,
		env,
		ctx,
	);
}

/**
 * PRD 16.6 #2. This is a cost control: an endpoint abandoned after a one-off
 * trial still holds a public URL and a hibernating WebSocket, and free users are
 * the side of the ledger that only ever costs money.
 */
describe("daily reclamation cron", () => {
	it("disables endpoints idle for 30 days, leaving active ones alone", async () => {
		const device = await registerDevice();
		const stale = await createEndpoint(device.device_token, "stale");
		const fresh = await createEndpoint(device.device_token, "fresh");

		await env.DB.prepare("UPDATE endpoints SET created_at = ? WHERE id = ?")
			.bind(Date.now() - 31 * DAY, stale.id)
			.run();

		await runCron();

		const rows = await env.DB.prepare(
			"SELECT id, enabled, disabled_reason FROM endpoints WHERE device_id = ?",
		)
			.bind(device.device_id)
			.all<{ id: string; enabled: number; disabled_reason: string | null }>();

		const byId = new Map(rows.results.map((row) => [row.id, row]));
		expect(byId.get(stale.id)?.enabled).toBe(0);
		expect(byId.get(stale.id)?.disabled_reason).toBe("inactive_30d");
		expect(byId.get(fresh.id)?.enabled).toBe(1);
	});

	it("keeps an endpoint that saw traffic recently, however old it is", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);

		await env.DB.prepare(
			"UPDATE endpoints SET created_at = ?, last_request_at = ? WHERE id = ?",
		)
			.bind(Date.now() - 400 * DAY, Date.now() - 2 * DAY, endpoint.id)
			.run();

		await runCron();

		const row = await env.DB.prepare("SELECT enabled FROM endpoints WHERE id = ?")
			.bind(endpoint.id)
			.first<{ enabled: number }>();
		expect(row?.enabled).toBe(1);
	});

	it("explains itself when a reclaimed endpoint is called", async () => {
		const device = await registerDevice();
		const endpoint = await createEndpoint(device.device_token);
		await env.DB.prepare("UPDATE endpoints SET created_at = ? WHERE id = ?")
			.bind(Date.now() - 31 * DAY, endpoint.id)
			.run();

		await runCron();

		const response = await postToHook(endpoint.slug, "{}");
		expect(response.status).toBe(403);
		expect(await response.text()).toContain("30 days");
	});
});
