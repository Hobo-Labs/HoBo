import { describe, expect, it } from "vitest";

import { deriveWebGuestFromBindle } from "./derive-web-guest.js";

describe("deriveWebGuestFromBindle", () => {
	it("fails closed when Bindle has no web entrypoint", async () => {
		const { bindle } = await import("@hobo/bindles");
		const definition = bindle((b) => ({ kv: b.kv() }));
		expect(() => deriveWebGuestFromBindle(definition, "")).toThrow(
			/no web entrypoint/,
		);
	});
});
