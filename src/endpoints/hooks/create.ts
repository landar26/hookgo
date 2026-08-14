import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { invalidateSlugCache } from "../../gateway";
import { newEndpointId, newSlug } from "../../lib/ids";
import { planLimits } from "../../plans";
import type { AppContext, EndpointRow } from "../../types";
import { QuotaExceededException, serialiseEndpoint } from "../shared";

export class EndpointCreate extends OpenAPIRoute {
	public schema = {
		tags: ["Endpoints"],
		summary: "Create a webhook endpoint and receive its public URL",
		operationId: "endpoints-create",
		security: [{ bearerAuth: [] }],
		request: {
			body: contentJson(
				z.object({
					label: z.string().max(64).optional(),
				}),
			),
		},
		responses: {
			"200": {
				description: "The created endpoint",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						id: z.string(),
						slug: z.string(),
						url: z.string(),
						label: z.string().nullable(),
						enabled: z.boolean(),
						disabled_reason: z.string().nullable(),
						created_at: z.number().int(),
						last_request_at: z.number().int().nullable(),
						request_count: z.number().int(),
					}),
				}),
			},
			...QuotaExceededException.schema(),
		},
	};

	public async handle(c: AppContext) {
		const data = await this.getValidatedData<typeof this.schema>();
		const device = c.get("device");
		const limits = planLimits(device.plan);

		const counted = await c.env.DB.prepare(
			"SELECT COUNT(*) AS n FROM endpoints WHERE device_id = ?",
		)
			.bind(device.id)
			.first<{ n: number }>();

		if ((counted?.n ?? 0) >= limits.maxEndpoints) {
			throw new QuotaExceededException(
				`This plan allows ${limits.maxEndpoints} endpoint(s). Delete one first.`,
			);
		}

		const row = await this.insertWithFreshSlug(c, device.id, data.body.label ?? null);
		// The gateway caches misses briefly; clear it so the new URL is live at once.
		await invalidateSlugCache(row.slug);

		return { success: true as const, result: serialiseEndpoint(c.env, row) };
	}

	/**
	 * A 22-char base62 slug collides with vanishing probability, but the column is
	 * UNIQUE and a 500 here would be a confusing first-run failure, so retry.
	 */
	private async insertWithFreshSlug(
		c: AppContext,
		deviceId: string,
		label: string | null,
	): Promise<EndpointRow> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const row: EndpointRow = {
				id: newEndpointId(),
				device_id: deviceId,
				slug: newSlug(),
				label,
				enabled: 1,
				created_at: Date.now(),
				last_request_at: null,
				request_count: 0,
				disabled_at: null,
				disabled_reason: null,
			};
			try {
				await c.env.DB.prepare(
					`INSERT INTO endpoints (id, device_id, slug, label, enabled, created_at)
					 VALUES (?, ?, ?, ?, 1, ?)`,
				)
					.bind(row.id, row.device_id, row.slug, row.label, row.created_at)
					.run();
				return row;
			} catch (err) {
				const message = String(err);
				if (!message.includes("UNIQUE") || attempt === 2) throw err;
			}
		}
		throw new Error("unreachable");
	}
}
