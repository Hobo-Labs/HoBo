import { createOwnerAuthority, type OwnerPrincipal } from "@hobo/identity-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
	type ActionCipher,
	ClaimError,
	createOwnedOneTimeActionStore,
	type OwnedOneTimeActionStore,
} from "../src/index.js";

const cipher: ActionCipher = {
	seal: (plaintext) =>
		`sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
	open: (sealed) =>
		Buffer.from(sealed.replace(/^sealed:/u, ""), "base64").toString("utf8"),
};

const NOW = Date.UTC(2026, 7, 8, 12);
const LATER = NOW + 2 * 3_600_000;
const PRINCIPAL_EXPIRY = new Date(NOW + 24 * 3_600_000).toISOString();
const IDS = ["a1", "a2"] as const;
const AUDIENCES = [
	"cloudflare-account-claim",
	"infisical-self-hosted",
] as const;
const OWNERS = [
	{ authority: 0, subject: "owner:ada", tenant: "tenant-a", namespace: "p-a" },
	{ authority: 0, subject: "owner:bob", tenant: "tenant-a", namespace: "p-a" },
	{ authority: 0, subject: "owner:ada", tenant: "tenant-b", namespace: "p-a" },
	{ authority: 0, subject: "owner:ada", tenant: "tenant-a", namespace: "p-b" },
	{ authority: 1, subject: "owner:ada", tenant: "tenant-a", namespace: "p-a" },
] as const;

type Slot = { principal: OwnerPrincipal; ended: boolean };
type Stored = {
	owner: number;
	audience: string;
	value: string;
	redeemed: boolean;
	expiresAt: number;
	gone: boolean;
};
type Model = { slots: Slot[]; actions: Map<string, Stored> };
type Real = { store: OwnedOneTimeActionStore };

const sameOwner = (model: Model, left: number, right: number) => {
	const a = OWNERS[left];
	const b = OWNERS[right];
	return (
		!model.slots[right].ended &&
		b.authority === 0 &&
		a.subject === b.subject &&
		a.tenant === b.tenant &&
		a.namespace === b.namespace
	);
};

class Put implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly id: (typeof IDS)[number],
		readonly owner: number,
		readonly audience: string,
	) {}
	check = () => true;
	async run(model: Model, real: Real) {
		const value = `https://claim.example/${this.id}/${this.owner}`;
		const owner = model.slots[this.owner];
		const accepted = OWNERS[this.owner].authority === 0 && !owner.ended;
		const put = real.store.put({
			id: this.id,
			value,
			owner: owner.principal,
			audience: this.audience,
			expiresAt: NOW + 3_600_000,
			singleUse: true,
			now: NOW,
		});
		if (!accepted) {
			await expect(put).rejects.toBeInstanceOf(ClaimError);
			return;
		}
		await put;
		model.actions.set(this.id, {
			owner: this.owner,
			audience: this.audience,
			value,
			redeemed: false,
			expiresAt: NOW + 3_600_000,
			gone: false,
		});
	}
	toString = () => `put(${this.id}, owner ${this.owner}, ${this.audience})`;
}

class Redeem implements fc.AsyncCommand<Model, Real> {
	constructor(
		readonly id: (typeof IDS)[number],
		readonly by: number,
		readonly audience: string,
		readonly forged: boolean,
		readonly at: number,
	) {}
	check = () => true;
	async run(model: Model, real: Real) {
		const stored = model.actions.get(this.id);
		const caller = model.slots[this.by].principal;
		const redeemed = real.store.redeem({
			id: this.id,
			principal: this.forged ? { ...caller } : caller,
			audience: this.audience,
			now: this.at,
		});
		const authorized =
			stored !== undefined &&
			!stored.gone &&
			!this.forged &&
			sameOwner(model, stored.owner, this.by) &&
			stored.audience === this.audience;
		if (!authorized) {
			await expect(redeemed).rejects.toThrow("not available");
			return;
		}
		if (stored.expiresAt <= this.at) {
			stored.gone = true;
			await expect(redeemed).rejects.toThrow("expired");
			return;
		}
		if (stored.redeemed) {
			await expect(redeemed).rejects.toThrow("already been redeemed");
			return;
		}
		stored.redeemed = true;
		expect((await redeemed).value).toBe(stored.value);
	}
	toString = () =>
		`redeem(${this.id}, by ${this.by}${this.forged ? " forged" : ""}, ${this.audience}, ${this.at === NOW ? "now" : "later"})`;
}

class End implements fc.AsyncCommand<Model, Real> {
	constructor(readonly slot: number) {}
	check = () => true;
	async run(model: Model) {
		model.slots[this.slot].ended = true;
		ends[OWNERS[this.slot].authority](model.slots[this.slot].principal);
	}
	toString = () => `end(${this.slot})`;
}

let ends: ((principal: OwnerPrincipal) => void)[] = [];

const party = fc.constantFrom(0, 0, 0, 0, 1, 2, 3, 4);

const put = fc
	.tuple(fc.constantFrom(...IDS), party, fc.constantFrom(...AUDIENCES))
	.map(([id, owner, audience]) => new Put(id, owner, audience));
const redeem = fc
	.tuple(
		fc.constantFrom(...IDS),
		party,
		fc.constantFrom(...AUDIENCES),
		fc.constantFrom(false, false, false, true),
		fc.constantFrom(NOW, NOW, NOW, LATER),
	)
	.map(
		([id, by, audience, forged, at]) =>
			new Redeem(id, by, audience, forged, at),
	);
const end = fc.nat(OWNERS.length - 1).map((slot) => new End(slot));
const commands = [put, put, redeem, redeem, redeem, redeem, end];

describe("owned one-time actions", () => {
	it("redeem only for the owner's current principal, once, before expiry", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.commands(commands, { maxCommands: 60, size: "large" }),
				async (cmds) => {
					const authorities = [createOwnerAuthority(), createOwnerAuthority()];
					ends = authorities.map(
						(authority) => (principal: OwnerPrincipal) =>
							authority.end(principal),
					);
					const slots = OWNERS.map((owner) => ({
						principal: authorities[owner.authority].issue({
							subject: owner.subject,
							tenant: owner.tenant,
							namespace: owner.namespace,
							scope: [],
							expiresAt: PRINCIPAL_EXPIRY,
						}),
						ended: false,
					}));
					const store = createOwnedOneTimeActionStore(cipher, {
						identity: authorities[0],
					});
					await fc.asyncModelRun(
						() => ({
							model: { slots, actions: new Map() },
							real: { store },
						}),
						cmds,
					);
				},
			),
			{ numRuns: 200, seed: 1225 },
		);
	});
});
