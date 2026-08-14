import type { Context } from "hono";

export interface DeviceRow {
	id: string;
	token_hash: string;
	plan: string;
	license_id: string | null;
	platform: string | null;
	app_version: string | null;
	created_at: number;
	last_seen_at: number | null;
	disabled_at: number | null;
	disabled_reason: string | null;
}

export interface EndpointRow {
	id: string;
	device_id: string;
	slug: string;
	label: string | null;
	enabled: number;
	created_at: number;
	last_request_at: number | null;
	request_count: number;
	disabled_at: number | null;
	disabled_reason: string | null;
}

export type AppEnv = {
	Bindings: Env;
	Variables: {
		/** Set by the deviceAuth middleware on every authenticated route. */
		device: DeviceRow;
	};
};

export type AppContext = Context<AppEnv>;
export type HandleArgs = [AppContext];
