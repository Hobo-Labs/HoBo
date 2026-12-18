import {
	createOwnedOneTimeActionStore,
	type OneTimeActionStore,
	type OwnedOneTimeActionStore,
	type PutOneTimeActionInput,
} from "@hobo/claims";
import { createOwnerAuthority } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";
import { sealClaimAction, sealOwnedClaimAction } from "../src/index.js";

const NOW = Date.UTC(2026, 11, 17);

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

const seal = (expiresAtMs: number, nowMs: number) =>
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
		await expect(seal(NOW + 60_000, NOW)).resolves.toBe("owner-claim");
	});

	it.each([
		["an unknown expiry", Number.NaN, NOW],
		["an infinite expiry", Number.POSITIVE_INFINITY, NOW],
		["a fractional expiry", NOW + 0.5, NOW],
		["an unknown clock", NOW + 60_000, Number.NaN],
		["an already passed expiry", NOW, NOW],
	])("refuses %s", async (_name, expiresAtMs, nowMs) => {
		sealed.length = 0;
		await expect(seal(expiresAtMs, nowMs)).rejects.toMatchObject({
			code: "SECRET_STORE_INVALID",
		});
		expect(sealed).toEqual([]);
	});
});

describe("sealOwnedClaimAction", () => {
	const cipher = {
		seal: (plaintext: string) => `sealed:${plaintext}`,
		open: (sealedValue: string) => sealedValue.slice("sealed:".length),
	};
	const owners = createOwnerAuthority();
	const principal = (subject: string) =>
		owners.issue({
			subject,
			tenant: "tenant-a",
			namespace: "project-a",
			scope: [],
			expiresAt: new Date(NOW + 3_600_000).toISOString(),
		});
	const owner = principal("owner:ada");
	const sealOwned = (
		store: OwnedOneTimeActionStore,
		expiresAtMs: number,
		nowMs: number,
	) =>
		sealOwnedClaimAction({
			store,
			owner,
			id: "owner-claim",
			audience: "infisical",
			value: "bearer",
			expiresAtMs,
			nowMs,
		});

	it("seals an action only its owner redeems", async () => {
		const store = createOwnedOneTimeActionStore(cipher, { identity: owners });
		await expect(sealOwned(store, NOW + 60_000, NOW)).resolves.toBe(
			"owner-claim",
		);
		const redeem = (by: ReturnType<typeof principal>) =>
			store.redeem({
				id: "owner-claim",
				principal: by,
				audience: "infisical",
				now: NOW,
			});
		await expect(redeem(principal("owner:bob"))).rejects.toThrow(
			"not available",
		);
		await expect(redeem(owner)).resolves.toMatchObject({ value: "bearer" });
	});

	it("refuses an action that would already be expired", async () => {
		const store = createOwnedOneTimeActionStore(cipher, { identity: owners });
		await expect(sealOwned(store, NOW, NOW)).rejects.toMatchObject({
			code: "SECRET_STORE_INVALID",
		});
	});
});
