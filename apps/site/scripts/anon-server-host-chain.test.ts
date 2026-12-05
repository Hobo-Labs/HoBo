import { describe, expect, it } from "vitest";

import { isOpenpouchRateLimitMessage } from "./anon-server-host-chain.mts";

describe("anon-server-host-chain cooldown", () => {
	it("detects OpenPouch rate-limit messages", () => {
		expect(isOpenpouchRateLimitMessage("429 Too Many Requests")).toBe(true);
		expect(isOpenpouchRateLimitMessage("rate limit exceeded")).toBe(true);
		expect(isOpenpouchRateLimitMessage("quota exhausted")).toBe(true);
		expect(isOpenpouchRateLimitMessage("ECONNRESET")).toBe(false);
	});
});
