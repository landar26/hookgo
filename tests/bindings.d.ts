import type { D1Migration } from "cloudflare:test";

// `Env` is the global interface generated into worker-configuration.d.ts by
// `wrangler types`; the test environment adds the migration list on top.
export type TestEnv = Env & {
	MIGRATIONS: D1Migration[];
};

declare module "cloudflare:test" {
	interface ProvidedEnv extends TestEnv {}
}
