import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { invalidateSlugCache } from "../../gateway";
import { assertAdmin } from "../../middleware/auth";
import type { AppContext, EndpointRow } from "../../types";
import { EndpointNotFoundException } from "../shared";

/**
 * The abuse kill switch (PRD 19.2 #6): "收到举报能在 5 分钟内禁用单个 endpoint".
 *
 * Takes a slug rather than an endpoint id because a slug is what an abuse report
 * actually contains — whoever reports it only ever saw the URL. Clearing the
 * edge cache makes the block effective within seconds, not minutes.
 */
export class AdminDisableEndpoint extends OpenAPIRoute {
	public schema = {
		tags: ["Admin"],
		summary: "Disable a single endpoint by slug (abuse response)",
		operationId: "admin-disable-endpoint",
		security: [{ bearerAuth: [] }],
		request: {
			params: z.object({ slug: z.string() }),
			body: contentJson(
				z.object({
					reason: z.enum(["abuse", "user"]).default("abuse"),
				}),
			),
		},
		responses: {
			"200": {
				description: "Endpoint disabled",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						slug: z.string(),
						endpoint_id: z.string(),
						device_id: z.string(),
						reason: z.string(),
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

		await c.env.DB.prepare(
			`UPDATE endpoints SET enabled = 0, disabled_at = ?, disabled_reason = ?
			 WHERE slug = ?`,
		)
			.bind(Date.now(), data.body.reason, data.params.slug)
			.run();

		await invalidateSlugCache(data.params.slug);

		return {
			success: true as const,
			result: {
				slug: existing.slug,
				endpoint_id: existing.id,
				device_id: existing.device_id,
				reason: data.body.reason,
			},
		};
	}
}
