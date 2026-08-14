import { ApiException } from "chanfana";
import type { MiddlewareHandler } from "hono";
import { sha256Hex, timingSafeEqual } from "../lib/crypto";
import { LAST_SEEN_WRITE_INTERVAL_MS } from "../plans";
import type { AppEnv, DeviceRow } from "../types";

class UnauthorizedException extends ApiException {
	default_message = "Invalid or missing device token";
	status = 401;
	code = 401;
}

class ForbiddenException extends ApiException {
	default_message = "This device has been disabled";
	status = 403;
	code = 4031;
}

export function bearerToken(header: string | undefined | null): string | null {
	if (!header) return null;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match ? match[1].trim() : null;
}

/**
 * Look a device up by its token.
 *
 * Only SHA-256(token) is stored (PRD 19.3), so the lookup is a hash comparison
 * against an indexed column — the plaintext token exists nowhere on the server.
 */
export async function deviceByToken(
	db: D1Database,
	token: string,
): Promise<DeviceRow | null> {
	const hash = await sha256Hex(token);
	return db
		.prepare("SELECT * FROM devices WHERE token_hash = ?")
		.bind(hash)
		.first<DeviceRow>();
}

/** Bearer device_token -> `c.var.device`. */
export const deviceAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
	const token = bearerToken(c.req.header("authorization"));
	if (!token) throw new UnauthorizedException();

	const device = await deviceByToken(c.env.DB, token);
	if (!device) throw new UnauthorizedException();
	if (device.disabled_at !== null) throw new ForbiddenException();

	c.set("device", device);

	// Throttled: a per-request write here would mean a D1 write on every poll.
	const now = Date.now();
	if ((device.last_seen_at ?? 0) < now - LAST_SEEN_WRITE_INTERVAL_MS) {
		const update = c.env.DB.prepare(
			"UPDATE devices SET last_seen_at = ? WHERE id = ?",
		)
			.bind(now, device.id)
			.run();
		if (c.executionCtx) {
			c.executionCtx.waitUntil(update);
		} else {
			await update;
		}
	}

	await next();
};

/**
 * Guards the abuse kill switch (PRD 19.2 #6). ADMIN_TOKEN is a Worker secret;
 * when it is unset the route is closed rather than open.
 */
export function assertAdmin(c: {
	env: Env;
	req: { header: (name: string) => string | undefined };
}): void {
	const expected = c.env.ADMIN_TOKEN;
	const provided = bearerToken(c.req.header("authorization"));
	if (!expected || !provided || !timingSafeEqual(expected, provided)) {
		throw new UnauthorizedException();
	}
}

export { ForbiddenException, UnauthorizedException };
