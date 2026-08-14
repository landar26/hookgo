import path from "node:path";
import {
	defineWorkersConfig,
	readD1Migrations,
} from "@cloudflare/vitest-pool-workers/config";

const migrationsPath = path.join(__dirname, "..", "migrations");
const migrations = await readD1Migrations(migrationsPath);

export default defineWorkersConfig({
	esbuild: {
		target: "esnext",
	},
	test: {
		setupFiles: ["./tests/apply-migrations.ts"],
		poolOptions: {
			workers: {
				singleWorker: true,
				wrangler: {
					configPath: "../wrangler.jsonc",
				},
				miniflare: {
					compatibilityFlags: ["experimental", "nodejs_compat"],
					bindings: {
						MIGRATIONS: migrations,
						// Overrides wrangler.jsonc so the 504 path is testable without
						// waiting 30 real seconds.
						FORWARD_TIMEOUT_MS: "1500",
						PUBLIC_HOST: "hooks.test.local",
						ABUSE_EMAIL: "abuse@test.local",
						ADMIN_TOKEN: "test-admin-token",
					},
				},
			},
		},
	},
});
