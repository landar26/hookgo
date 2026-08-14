import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { planLimits } from "../../plans";
import { monthKey } from "../../relay/deviceRelay";
import type { AppContext } from "../../types";
import { publicUrls } from "../shared";

/** Plan, limits and live usage. Usage comes from the Durable Object, which is
 * the authoritative counter — D1 only holds the periodically flushed copy. */
export class DeviceMe extends OpenAPIRoute {
	public schema = {
		tags: ["Devices"],
		summary: "Current device, plan, limits and usage",
		operationId: "devices-me",
		security: [{ bearerAuth: [] }],
		responses: {
			"200": {
				description: "Device state",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						device_id: z.string(),
						plan: z.string(),
						limits: z.object({
							max_endpoints: z.number().int(),
							monthly_webhooks: z.number().int(),
						}),
						usage: z.object({
							period: z.string(),
							webhooks: z.number().int(),
						}),
						endpoint_count: z.number().int(),
						connected: z.boolean(),
						public_host: z.string(),
						relay_url: z.string(),
						hook_url_template: z.string(),
					}),
				}),
			},
		},
	};

	public async handle(c: AppContext) {
		const device = c.get("device");
		const limits = planLimits(device.plan);

		const counted = await c.env.DB.prepare(
			"SELECT COUNT(*) AS n FROM endpoints WHERE device_id = ?",
		)
			.bind(device.id)
			.first<{ n: number }>();

		let usage = { period: monthKey(), webhooks: 0 };
		let connected = false;
		try {
			const stub = c.env.RELAY.get(c.env.RELAY.idFromName(device.id));
			const stats = (await (
				await stub.fetch("https://relay.internal/stats")
			).json()) as { period: string; webhooks: number; connected: boolean };
			usage = { period: stats.period, webhooks: stats.webhooks };
			connected = stats.connected;
		} catch {
			// Fall back to the flushed copy rather than failing the whole call.
			const row = await c.env.DB.prepare(
				"SELECT webhooks FROM usage_months WHERE device_id = ? AND period = ?",
			)
				.bind(device.id, monthKey())
				.first<{ webhooks: number }>();
			usage.webhooks = row?.webhooks ?? 0;
		}

		return {
			success: true as const,
			result: {
				device_id: device.id,
				plan: device.plan,
				limits: {
					max_endpoints: limits.maxEndpoints,
					monthly_webhooks: limits.monthlyWebhooks,
				},
				usage,
				endpoint_count: counted?.n ?? 0,
				connected,
				...publicUrls(c.env),
			},
		};
	}
}
