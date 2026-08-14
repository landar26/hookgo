/**
 * Bindings that `wrangler types` cannot see because they are secrets rather than
 * entries in wrangler.jsonc. Declared here so worker-configuration.d.ts stays
 * regenerable.
 *
 *   npx wrangler secret put ADMIN_TOKEN
 *
 * For local dev put it in `.dev.vars` (see .dev.vars.example).
 */
declare namespace Cloudflare {
	interface Env {
		/** Guards /v1/admin/*. When unset those routes reject everything. */
		ADMIN_TOKEN?: string;
	}
}
