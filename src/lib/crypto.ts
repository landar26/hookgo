const HEX = "0123456789abcdef";

export async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(input),
	);
	const bytes = new Uint8Array(digest);
	let out = "";
	for (const byte of bytes) {
		out += HEX[byte >> 4] + HEX[byte & 0x0f];
	}
	return out;
}

/** Constant-time comparison, for admin tokens and (later) license keys. */
export function timingSafeEqual(a: string, b: string): boolean {
	const ab = new TextEncoder().encode(a);
	const bb = new TextEncoder().encode(b);
	if (ab.byteLength !== bb.byteLength) return false;
	let diff = 0;
	for (let i = 0; i < ab.byteLength; i++) diff |= ab[i] ^ bb[i];
	return diff === 0;
}

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	// Chunked so a 1 MB body doesn't blow the argument limit of String.fromCharCode.
	let binary = "";
	const CHUNK = 0x8000;
	for (let i = 0; i < view.length; i += CHUNK) {
		binary += String.fromCharCode(...view.subarray(i, i + CHUNK));
	}
	return btoa(binary);
}

export function fromBase64(b64: string): Uint8Array {
	const binary = atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}
