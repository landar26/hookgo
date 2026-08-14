import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { newDeviceId, newDeviceToken } from "../../lib/ids";
import { DEFAULT_PLAN, planLimits } from "../../plans";
import type { AppContext } from "../../types";
import { clientIp, publicUrls, TooManyRequestsException } from "../shared";

/**
 * Anonymous device registration (PRD 3.2 — No Account Required).
 *
 * The token is returned exactly once; only its SHA-256 is persisted (PRD 19.3),
 * so a database leak cannot be turned into working credentials. The App keeps
 * the plaintext in the Keychain.
 */
export class DeviceRegister extends OpenAPIRoute {
	public schema = {
		tags: ["Devices"],
		summary: "Register an anonymous device and receive a device token",
		operationId: "devices-register",
		request: {
			body: contentJson(
				z.object({
					platform: z.string().max(32).optional(),
					app_version: z.string().max(32).optional(),
				}),
			),
		},
		responses: {
			"200": {
				description: "The device token. Shown once, never retrievable again.",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						device_id: z.string(),
						device_token: z.string(),
						plan: z.string(),
						limits: z.object({
							max_endpoints: z.number().int(),
							monthly_webhooks: z.number().int(),
						}),
						public_host: z.string(),
						relay_url: z.string(),
						hook_url_template: z.string(),
					}),
				}),
			},
			...TooManyRequestsException.schema(),
		},
	};

	public async handle(c: AppContext) {
		const data = await this.getValidatedData<typeof this.schema>();

		// Registration is unauthenticated, so it is the one endpoint a script can
		// hammer to mint identities. Cap it per source IP.
		const { success } = await c.env.REGISTER_RL.limit({ key: clientIp(c) });
		if (!success) throw new TooManyRequestsException();

		const id = newDeviceId();
		const token = newDeviceToken();
		const limits = planLimits(DEFAULT_PLAN);

		await c.env.DB.prepare(
			`INSERT INTO devices (id, token_hash, plan, platform, app_version, created_at, last_seen_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				id,
				await sha256Hex(token),
				DEFAULT_PLAN,
				data.body.platform ?? "macos",
				data.body.app_version ?? null,
				Date.now(),
				Date.now(),
			)
			.run();

		const urls = publicUrls(c.env);

		return {
			success: true as const,
			result: {
				device_id: id,
				device_token: token,
				plan: DEFAULT_PLAN,
				limits: {
					max_endpoints: limits.maxEndpoints,
					monthly_webhooks: limits.monthlyWebhooks,
				},
				...urls,
			},
		};
	}
}
