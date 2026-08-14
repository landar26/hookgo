import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { invalidateSlugCache } from "../../gateway";
import { assertAdmin } from "../../middleware/auth";
import type { AppContext, DeviceRow, EndpointRow } from "../../types";
import { EndpointNotFoundException } from "../shared";

/**
 * Undo for the abuse kill switch.
 *
 * `AdminDisableEndpoint` had no counterpart: a false-positive takedown could
 * only be reversed by the owning device calling PATCH /v1/endpoints/:id, which
 * the operator cannot do — they hold ADMIN_TOKEN, not a device token. Takes a
 * slug for symmetry with disable, since that is still what the operator has in
 * front of them.
 */
export class AdminEnableEndpoint extends OpenAPIRoute {
	public schema = {
		tags: ["Admin"],
		summary: "Re-enable an endpoint disabled by mistake",
		operationId: "admin-enable-endpoint",
		security: [{ bearerAuth: [] }],
		request: {
			params: z.object({ slug: z.string() }),
		},
		responses: {
			"200": {
				description: "Endpoint re-enabled",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						slug: z.string(),
						endpoint_id: z.string(),
						device_id: z.string(),
						device_disabled: z.boolean(),
					}),
				}),
			},
			...EndpointNotFoundException.schema(),
		},
	};

	public async handle(c: AppContext) {
		assertAdmin(c);
		const data = await this.getValidatedData<typeof this.schema>();

		const existing = await c.env.DB.prepare(
			"SELECT * FROM endpoints WHERE slug = ?",
		)
			.bind(data.params.slug)
			.first<EndpointRow>();

		if (!existing) throw new EndpointNotFoundException();

		// Clearing disabled_reason too, so an endpoint restored after an
		// inactive_30d reclaim is indistinguishable from one that never lapsed.
		await c.env.DB.prepare(
			`UPDATE endpoints
			 SET enabled = 1, disabled_at = NULL, disabled_reason = NULL
			 WHERE slug = ?`,
		)
			.bind(data.params.slug)
			.run();

		// Same as disable: without this the restore waits out the 60s slug cache.
		await invalidateSlugCache(data.params.slug);

		// The gateway checks the device before it ever looks at the endpoint
		// (gateway.ts), so re-enabling an endpoint on a disabled device changes
		// nothing visible. Surfaced so the console can say that, rather than
		// leaving the operator to conclude the button is broken.
		const device = await c.env.DB.prepare(
			"SELECT disabled_at FROM devices WHERE id = ?",
		)
			.bind(existing.device_id)
			.first<Pick<DeviceRow, "disabled_at">>();

		return {
			success: true as const,
			result: {
				slug: existing.slug,
				endpoint_id: existing.id,
				device_id: existing.device_id,
				device_disabled: (device?.disabled_at ?? null) !== null,
			},
		};
	}
}
