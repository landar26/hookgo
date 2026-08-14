const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * Random base62 string of `length` characters.
 *
 * Rejection sampling keeps the distribution uniform — a plain `byte % 62` would
 * bias the first four characters, and slug unguessability is a security
 * property here (PRD 19.2 #4), not a cosmetic one.
 */
export function base62(length: number): string {
	let out = "";
	while (out.length < length) {
		const bytes = new Uint8Array(length * 2);
		crypto.getRandomValues(bytes);
		for (const byte of bytes) {
			if (byte >= 248) continue; // 248 = 4 * 62; keeps each residue equally likely
			out += BASE62[byte % 62];
			if (out.length === length) break;
		}
	}
	return out;
}

/** 22 chars base62 ~= 131 bits. Not enumerable (PRD 19.2 #4). */
export const SLUG_LENGTH = 22;

export function newSlug(): string {
	return base62(SLUG_LENGTH);
}

export function isValidSlug(slug: string): boolean {
	return slug.length === SLUG_LENGTH && /^[0-9A-Za-z]+$/.test(slug);
}

export function newDeviceId(): string {
	return `dev_${base62(20)}`;
}

export function newEndpointId(): string {
	return `ep_${base62(20)}`;
}

/**
 * Device token: 32 random bytes, base62-encoded so it survives being pasted
 * into headers and Keychain without escaping. Only its SHA-256 is persisted
 * server-side (PRD 19.3).
 */
export function newDeviceToken(): string {
	return `dvt_${base62(43)}`;
}
