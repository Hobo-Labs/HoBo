import { createHash } from "node:crypto";

export type PinnedFetchFailure =
	| "INVALID_DIGEST"
	| "HTTP_STATUS"
	| "SIZE_EXCEEDED"
	| "DIGEST_MISMATCH";

export class PinnedFetchError extends Error {
	readonly code: PinnedFetchFailure;
	readonly url: string;

	constructor(code: PinnedFetchFailure, url: string, message: string) {
		super(message);
		this.name = "PinnedFetchError";
		this.code = code;
		this.url = url;
	}
}

export type Sha256Digest = string & { readonly __sha256Digest: unique symbol };

const SHA256_HEX = /^[0-9a-f]{64}$/u;

export function parseSha256Digest(value: string): Sha256Digest {
	const digest = value.startsWith("sha256:")
		? value.slice("sha256:".length)
		: value;
	if (!SHA256_HEX.test(digest)) {
		throw new PinnedFetchError(
			"INVALID_DIGEST",
			"",
			`a pinned sha256 digest is 64 lowercase hex characters, optionally prefixed by sha256:, not ${JSON.stringify(value)}`,
		);
	}
	return digest as Sha256Digest;
}

export interface FetchPinnedOptions {
	readonly fetch?: typeof fetch;
	readonly signal?: AbortSignal;
	readonly headers?: HeadersInit;
	readonly maxBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

export async function fetchPinned(
	url: string | URL,
	sha256: string,
	options: FetchPinnedOptions = {},
): Promise<Uint8Array> {
	const href = String(url);
	let expected: Sha256Digest;
	try {
		expected = parseSha256Digest(sha256);
	} catch (error) {
		throw error instanceof PinnedFetchError
			? new PinnedFetchError(error.code, href, `${href}: ${error.message}`)
			: error;
	}
	const limit = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const init: RequestInit = {
		redirect: "follow",
		signal: options.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
	};
	if (options.headers !== undefined) init.headers = options.headers;
	const response = await (options.fetch ?? fetch)(href, init);
	if (!response.ok || response.body === null) {
		await response.body?.cancel();
		throw new PinnedFetchError(
			"HTTP_STATUS",
			href,
			`${href} answered HTTP ${response.status} ${response.statusText}`.trim(),
		);
	}
	const hash = createHash("sha256");
	const chunks: Uint8Array[] = [];
	let received = 0;
	const reader = response.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > limit) {
			await reader.cancel();
			throw new PinnedFetchError(
				"SIZE_EXCEEDED",
				href,
				`${href} sent more than ${limit} bytes`,
			);
		}
		hash.update(value);
		chunks.push(value);
	}
	const actual = hash.digest("hex");
	if (actual !== expected) {
		throw new PinnedFetchError(
			"DIGEST_MISMATCH",
			href,
			`${href} hashes to sha256 ${actual} but the pin is ${expected}; refusing to use these bytes`,
		);
	}
	const bytes = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}
