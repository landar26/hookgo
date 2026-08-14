import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { invalidateSlugCache } from "../../gateway";
import type { AppContext, EndpointRow } from "../../types";
import { EndpointNotFoundException } from "../shared";

export class EndpointDelete extends OpenAPIRoute {
	public schema = {
		tags: ["Endpoints"],
		summary: "Delete an endpoint",
		operationId: "endpoints-delete",
		security: [{ bearerAuth: [] }],
		request: {
			params: z.object({ id: z.string() }),
		},
		responses: {
			"200": {
				description: "Deleted",
				...contentJson({
					success: z.literal(true),
					result: z.object({ id: z.string(), slug: z.string() }),
				}),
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

		await c.env.DB.prepare("DELETE FROM endpoints WHERE id = ? AND device_id = ?")
			.bind(existing.id, device.id)
			.run();

		// Without this the slug would keep resolving from the edge cache for up to
		// a minute after deletion.
		await invalidateSlugCache(existing.slug);

		return {
			success: true as const,
			result: { id: existing.id, slug: existing.slug },
		};
	}
}
