import { createOwnerAuthority } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";

import {
	type ActionCipher,
	assertNoSecrets,
	type ClaimEvent,
	createOwnedOneTimeActionStore,
	type PutOwnedOneTimeActionInput,
} from "../src/index.js";

// A reversible stand-in for the real secret infrastructure. The test cares that
// nothing stores the plaintext, not about the algorithm.
const cipher: ActionCipher = {
	seal: (plaintext) =>
		`sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
	open: (sealed) =>
		Buffer.from(sealed.replace(/^sealed:/u, ""), "base64").toString("utf8"),
};

const NOW = Date.UTC(2026, 7, 8, 12);
const CLAIM_URL = "https://dash.cloudflare.com/claim?token=abc123def456";

describe("owned one-time action store", () => {
	const owners = createOwnerAuthority();
	const owner = owners.issue({
		subject: "owner:ada",
		tenant: "tenant-a",
		namespace: "project-a",
		scope: [],
		expiresAt: new Date(NOW + 86_400_000).toISOString(),
	});
	const put = (
		overrides: Partial<PutOwnedOneTimeActionInput> = {},
	): PutOwnedOneTimeActionInput => ({
		id: "action-1",
		value: CLAIM_URL,
		owner,
		audience: "cloudflare-account-claim",
		expiresAt: NOW + 3_600_000,
		singleUse: true,
		now: NOW - 1,
		...overrides,
	});
	const store = () =>
		createOwnedOneTimeActionStore(cipher, { identity: owners });

	it("returns only a reference from put", async () => {
		const ref = await store().put(put());
		expect(JSON.stringify(ref)).not.toContain("abc123def456");
		expect(ref.id).toBe("action-1");
	});

	it("revokes and expires actions", async () => {
		const actions = store();
		await actions.put(put({ id: "a" }));
		await actions.put(put({ id: "b", expiresAt: NOW, now: NOW - 2 }));
		await actions.revoke("a");
		expect(await actions.expire(NOW)).toBe(1);
	});

	it("audits redemptions without recording the bearer value", async () => {
		const actions = store();
		await actions.put(put());
		await actions.redeem({
			id: "action-1",
			principal: owner,
			audience: "cloudflare-account-claim",
			now: NOW,
		});
		const audit = JSON.stringify(actions.audit());
		expect(audit).toContain("redeemed");
		expect(audit).not.toContain("abc123def456");
	});

	it.each([
		["an unknown", Number.NaN],
		["an infinite", Number.POSITIVE_INFINITY],
		["a fractional", NOW + 0.5],
	])("refuses to store an action with %s expiry", async (_name, expiresAt) => {
		const actions = store();
		await expect(actions.put(put({ expiresAt }))).rejects.toMatchObject({
			code: "ONE_TIME_ACTION_EXPIRED",
		});
		expect(await actions.expire(NOW + 7_200_000)).toBe(0);
	});

	it("refuses to redeem or expire against an unknown clock", async () => {
		const actions = store();
		await actions.put(put());
		await expect(
			actions.redeem({
				id: "action-1",
				principal: owner,
				audience: "cloudflare-account-claim",
				now: Number.NaN,
			}),
		).rejects.toMatchObject({ code: "ONE_TIME_ACTION_EXPIRED" });
		await expect(actions.expire(Number.NaN)).rejects.toMatchObject({
			code: "ONE_TIME_ACTION_EXPIRED",
		});
		expect(await actions.expire(NOW + 7_200_000)).toBe(1);
	});
});

describe("event secret guard", () => {
	it("accepts a reference-only event", () => {
		const event: ClaimEvent = {
			type: "ClaimActionSecured",
			itemId: "item-cf",
			oneTimeActionRef: "action-1",
			deadline: NOW,
		};
		expect(() => assertNoSecrets(event)).not.toThrow();
	});

	it.each([
		[
			"a claim url with a token",
			{ type: "ClaimStatusObserved", itemId: "i", observedStatus: CLAIM_URL },
		],
		[
			"a connection string",
			{
				type: "ClaimStatusObserved",
				itemId: "i",
				observedStatus: "postgresql://u:p@h/db",
			},
		],
		[
			"a bearer token",
			{
				type: "ClaimStatusObserved",
				itemId: "i",
				observedStatus: "Bearer abcdefghijkl",
			},
		],
		[
			"a private key",
			{
				type: "ClaimStatusObserved",
				itemId: "i",
				observedStatus: "-----BEGIN RSA PRIVATE KEY-----",
			},
		],
		[
			"an admin key assignment",
			{
				type: "ClaimStatusObserved",
				itemId: "i",
				observedStatus: "adminKey=convex-abc",
			},
		],
	])("refuses to append an event carrying %s", (_label, event) => {
		// SAFETY: `expect(() => assertNoSecrets(event as ClaimEvent)).toThrow(` is required at this I/O or test boundary.
		expect(() => assertNoSecrets(event as ClaimEvent)).toThrow(
			/refusing to append/u,
		);
	});
});
