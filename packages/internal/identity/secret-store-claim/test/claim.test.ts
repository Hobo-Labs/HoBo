import {
	createOwnedOneTimeActionStore,
	type OwnedOneTimeActionStore,
} from "@hobo/claims";
import { createOwnerAuthority } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";
import { sealOwnedClaimAction } from "../src/index.js";

const NOW = Date.UTC(2026, 11, 17);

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

	it.each([
		["an unknown expiry", Number.NaN, NOW],
		["an infinite expiry", Number.POSITIVE_INFINITY, NOW],
		["a fractional expiry", NOW + 0.5, NOW],
		["an unknown clock", NOW + 60_000, Number.NaN],
		["an already passed expiry", NOW, NOW],
	])(
		"refuses %s before storing anything",
		async (_name, expiresAtMs, nowMs) => {
			const store = createOwnedOneTimeActionStore(cipher, { identity: owners });
			await expect(sealOwned(store, expiresAtMs, nowMs)).rejects.toMatchObject({
				code: "SECRET_STORE_INVALID",
			});
			expect(store.audit()).toEqual([]);
		},
	);
});
