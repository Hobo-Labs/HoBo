import type { OneTimeActionStore, PutOneTimeActionInput } from "@hobo/claims";
import { type EpochMs, epochMs } from "@hobo/core/measure";
import { describe, expect, it } from "vitest";
import { sealClaimAction } from "../src/index.js";

const NOW = epochMs(Date.UTC(2026, 11, 17));

const sealed: PutOneTimeActionInput[] = [];
const store: OneTimeActionStore = {
	put: async (input) => {
		sealed.push(input);
		return {
			id: input.id,
			audience: input.audience,
			expiresAt: input.expiresAt,
		};
	},
	redeem: async () => {
		throw new Error("not redeemed in this test");
	},
	revoke: async () => {},
	expire: async () => 0,
	audit: () => [],
};

const seal = (expiresAtMs: EpochMs, nowMs: EpochMs) =>
	sealClaimAction({
		store,
		scope: { tenantId: "t", projectId: "p", sessionId: "s" },
		id: "owner-claim",
		audience: "infisical",
		value: "bearer",
		expiresAtMs,
		nowMs,
	});

describe("sealClaimAction", () => {
	it("seals an action that expires in the future", async () => {
		await expect(seal(epochMs(NOW + 60_000), NOW)).resolves.toBe("owner-claim");
	});

	it.each([
		["an expiry at the clock", NOW],
		["an already passed expiry", epochMs(NOW - 1)],
	])("refuses %s", async (_name, expiresAtMs) => {
		sealed.length = 0;
		await expect(seal(expiresAtMs, NOW)).rejects.toMatchObject({
			code: "SECRET_STORE_INVALID",
		});
		expect(sealed).toEqual([]);
	});
});
