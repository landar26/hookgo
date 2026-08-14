import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { invalidateSlugCache } from "../../gateway";
import type { AppContext, EndpointRow } from "../../types";
import { EndpointNotFoundException, serialiseEndpoint } from "../shared";

/**
 * Rename, disable, or re-enable an endpoint.
 *
 * Re-enabling is what makes the 30-day reclamation of PRD 16.6 #2 acceptable:
 * the endpoint keeps its slug, so the URL already pasted into Stripe keeps
 * working after a one-click restore.
 */
export class EndpointUpdate extends OpenAPIRoute {
	public schema = {
		tags: ["Endpoints"],
		summary: "Rename, disable or re-enable an endpoint",
		operationId: "endpoints-update",
		security: [{ bearerAuth: [] }],
		request: {
			params: z.object({ id: z.string() }),
			body: contentJson(
				z.object({
					label: z.string().max(64).nullable().optional(),
					enabled: z.boolean().optional(),
				}),
			),
		},
		responses: {
			"200": {
				description: "The updated endpoint",
				...contentJson({ success: z.literal(true), result: z.any() }),
			},
			...EndpointNotFoundException.schema(),
		},
	};

	public async handle(c: AppContext) {
		const data = await this.getValidatedData<typeof this.schema>();
		const device = c.get("device");

		const existing = await c.env.DB.prepare(
			"SELECT * FROM endpoints WHERE id = ? AND device_id = ?",
		)
			.bind(data.params.id, device.id)
			.first<EndpointRow>();

		if (!existing) throw new EndpointNotFoundException();

		const label =
			data.body.label === undefined ? existing.label : data.body.label;
		const enabled =
			data.body.enabled === undefined ? Boolean(existing.enabled) : data.body.enabled;

		// A user re-enabling an endpoint clears the reclamation marker; a user
		// disabling one is recorded as 'user' so it is distinguishable from an
		// abuse takedown.
		const disabledAt = enabled ? null : (existing.disabled_at ?? Date.now());
		const disabledReason = enabled
			? null
			: (existing.enabled ? "user" : existing.disabled_reason);

		await c.env.DB.prepare(
			`UPDATE endpoints
			 SET label = ?, enabled = ?, disabled_at = ?, disabled_reason = ?
			 WHERE id = ? AND device_id = ?`,
		)
			.bind(
				label,
				enabled ? 1 : 0,
				disabledAt,
				disabledReason,
				existing.id,
				device.id,
			)
			.run();

		await invalidateSlugCache(existing.slug);

		return {
			success: true as const,
			result: serialiseEndpoint(c.env, {
				...existing,
				label,
				enabled: enabled ? 1 : 0,
				disabled_at: disabledAt,
				disabled_reason: disabledReason,
			}),
		};
	}
}
