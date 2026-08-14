import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import type { AppContext, EndpointRow } from "../../types";
import { serialiseEndpoint } from "../shared";

export class EndpointList extends OpenAPIRoute {
	public schema = {
		tags: ["Endpoints"],
		summary: "List this device's endpoints",
		operationId: "endpoints-list",
		security: [{ bearerAuth: [] }],
		responses: {
			"200": {
				description: "Endpoints owned by the authenticated device",
				...contentJson({
					success: z.literal(true),
					result: z.array(z.any()),
				}),
			},
		},
	};

	public async handle(c: AppContext) {
		const device = c.get("device");
		const { results } = await c.env.DB.prepare(
			"SELECT * FROM endpoints WHERE device_id = ? ORDER BY created_at DESC",
		)
			.bind(device.id)
			.all<EndpointRow>();

		return {
			success: true as const,
			result: results.map((row) => serialiseEndpoint(c.env, row)),
		};
	}
}
