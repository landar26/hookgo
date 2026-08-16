import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { ABUSE_EMAIL } from "../constants";
import type { AppContext } from "../types";
import { publicUrls } from "./shared";

/**
 * Unauthenticated client bootstrap.
 *
 * `fallback_hosts` exists for PRD 19.2 #7: if the primary domain is ever flagged
 * by Safe Browsing or an email gateway, every user's endpoint dies at once. The
 * App polls this so a domain switch can be rolled out without shipping a build.
 */
export class ConfigRead extends OpenAPIRoute {
	public schema = {
		tags: ["Config"],
		summary: "Relay hosts and minimum supported app version",
		operationId: "config-read",
		responses: {
			"200": {
				description: "Client bootstrap config",
				...contentJson({
					success: z.literal(true),
					result: z.object({
						public_host: z.string(),
						relay_url: z.string(),
						hook_url_template: z.string(),
						fallback_hosts: z.array(z.string()),
						min_app_version: z.string().nullable(),
						abuse_email: z.string().nullable(),
					}),
				}),
			},
		},
	};

	public async handle(c: AppContext) {
		const fallbacks = (c.env.FALLBACK_HOSTS ?? "")
			.split(",")
			.map((host) => host.trim())
			.filter(Boolean);

		return {
			success: true as const,
			result: {
				...publicUrls(c.env),
				fallback_hosts: fallbacks,
				min_app_version: c.env.MIN_APP_VERSION || null,
				abuse_email: ABUSE_EMAIL,
			},
		};
	}
}
