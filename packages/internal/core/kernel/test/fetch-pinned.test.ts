import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
	fetchPinned,
	PinnedFetchError,
	parseSha256Digest,
} from "../src/fetch-pinned.js";

const PAYLOAD = new TextEncoder().encode("pinned release bytes");
const DIGEST = createHash("sha256").update(PAYLOAD).digest("hex");
const URL_UNDER_TEST = "https://releases.example.test/tool.tar.gz";

function serving(body: Uint8Array, status = 200): typeof fetch {
	return async () => new Response(body, { status });
}

async function failure(
	promise: Promise<Uint8Array>,
): Promise<PinnedFetchError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof PinnedFetchError) return error;
		throw error;
	}
	throw new Error("expected fetchPinned to refuse");
}

describe("fetchPinned", () => {
	it("returns the bytes when they hash to the pin", async () => {
		const bytes = await fetchPinned(URL_UNDER_TEST, DIGEST, {
			fetch: serving(PAYLOAD),
		});
		expect(Buffer.from(bytes).equals(Buffer.from(PAYLOAD))).toBe(true);
	});

	it("accepts an OCI-style sha256: prefix", async () => {
		const bytes = await fetchPinned(URL_UNDER_TEST, `sha256:${DIGEST}`, {
			fetch: serving(PAYLOAD),
		});
		expect(bytes.byteLength).toBe(PAYLOAD.byteLength);
	});

	it("refuses bytes that do not hash to the pin", async () => {
		const error = await failure(
			fetchPinned(URL_UNDER_TEST, DIGEST, {
				fetch: serving(new TextEncoder().encode("tampered release bytes")),
			}),
		);
		expect(error.code).toBe("DIGEST_MISMATCH");
		expect(error.url).toBe(URL_UNDER_TEST);
	});

	it("refuses a malformed pin before any request", async () => {
		let requested = false;
		const error = await failure(
			fetchPinned(URL_UNDER_TEST, DIGEST.toUpperCase(), {
				fetch: async () => {
					requested = true;
					return new Response(PAYLOAD);
				},
			}),
		);
		expect(error.code).toBe("INVALID_DIGEST");
		expect(requested).toBe(false);
	});

	it("refuses an unsuccessful response", async () => {
		const error = await failure(
			fetchPinned(URL_UNDER_TEST, DIGEST, { fetch: serving(PAYLOAD, 404) }),
		);
		expect(error.code).toBe("HTTP_STATUS");
	});

	it("stops reading past the size bound", async () => {
		const error = await failure(
			fetchPinned(URL_UNDER_TEST, DIGEST, {
				fetch: serving(PAYLOAD),
				maxBytes: PAYLOAD.byteLength - 1,
			}),
		);
		expect(error.code).toBe("SIZE_EXCEEDED");
	});
});

describe("parseSha256Digest", () => {
	it("normalizes the prefixed and bare forms to the same digest", () => {
		expect(parseSha256Digest(`sha256:${DIGEST}`)).toBe(
			parseSha256Digest(DIGEST),
		);
	});

	it.each([
		"",
		"abc",
		`${DIGEST}0`,
		`sha512:${DIGEST}`,
		DIGEST.replace(/^./u, "g"),
	])("refuses %j", (value) => {
		expect(() => parseSha256Digest(value)).toThrow(PinnedFetchError);
	});
});
