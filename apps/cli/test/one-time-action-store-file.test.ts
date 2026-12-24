/**
 * The durable one-time-action store: sealing, single use, and denial.
 *
 * A one-time action that only exists in memory is a claim ceremony that cannot
 * survive the process that started it — and the ceremony is by definition the
 * step a human performs later. So this store is on the critical path of every
 * anonymous deployment someone eventually claims, and three of its properties
 * are security properties rather than conveniences.
 *
 * **Denial is not an oracle.** An unknown id, an id belonging to another
 * session, and an id whose audience does not match all produce the *same*
 * refusal. Distinguishing them would let a holder of one action enumerate
 * which ids exist and which fields they mismatch on — turning the store into a
 * lookup service for other people's pending claims. The tests assert the
 * messages are identical, not merely that each is refused.
 *
 * **Single use is enforced by rename, before decryption.** The atomic rename
 * is the gate: two concurrent redemptions cannot both win it, and the value is
 * only decrypted after it has been won. A store that decrypted first and
 * marked used afterwards would hand the plaintext to both racers.
 *
 * **The audit records outcomes, never the bearer.** The whole point of sealing
 * the value at rest is defeated if redeeming it writes it to a log, so there
 * is a test that scans the entire audit trail for the secret.
 *
 * The key lives in HOBO_HOME because that is the same trust boundary the
 * Station's own material sits behind. It is not a secrets manager and does not
 * pretend to be one — but it does have to survive a restart, so a second store
 * over the same home must be able to redeem what the first one sealed.
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	PutOwnedOneTimeActionInput,
	RedeemOwnedOneTimeActionInput,
} from "@hobo/claims";
import { afterEach, describe, expect, it } from "vitest";

import {
	createFileOneTimeActionStore,
	type FileOneTimeActionStore,
} from "../src/one-time-action-store-file.js";

const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0))
		rmSync(home, { recursive: true, force: true });
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-ota-"));
	homes.push(dir);
	return dir;
}

const SECRET = "the-bearer-value-nobody-should-log";
const FUTURE = 4_000_000_000_000;

type OwnerFields = { tenant?: string; namespace?: string };

function action(
	store: FileOneTimeActionStore,
	over: Partial<Omit<PutOwnedOneTimeActionInput, "owner">> & OwnerFields = {},
): PutOwnedOneTimeActionInput {
	const {
		tenant = "tenant-a",
		namespace = "project-a/session-a",
		...rest
	} = over;
	return {
		id: "act-1",
		value: SECRET,
		owner: store.owner({ tenant, namespace, nowMs: 0 }),
		audience: "claim",
		expiresAt: FUTURE,
		singleUse: true,
		now: 0,
		...rest,
	};
}

function redemption(
	store: FileOneTimeActionStore,
	over: Partial<Omit<RedeemOwnedOneTimeActionInput, "principal">> &
		OwnerFields = {},
): RedeemOwnedOneTimeActionInput {
	const {
		tenant = "tenant-a",
		namespace = "project-a/session-a",
		now = 1_000,
		...rest
	} = over;
	return {
		id: "act-1",
		principal: store.owner({ tenant, namespace, nowMs: now }),
		audience: "claim",
		now,
		...rest,
	};
}

/** The message of the refusal, or a marker when there was none. */
async function refusal(run: () => Promise<object>): Promise<string> {
	try {
		await run();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "no-refusal";
}

describe("sealing and redeeming", () => {
	it("returns the value it sealed", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		expect((await store.redeem(redemption(store))).value).toBe(SECRET);
	});

	it("hands back a reference without the value", async () => {
		// The ref goes into a URL or a message; carrying the bearer would defeat
		// the point of storing it separately.
		const store = createFileOneTimeActionStore({ home: home() });
		const ref = await store.put(action(store));
		expect(ref).toEqual({ id: "act-1", audience: "claim", expiresAt: FUTURE });
		expect(JSON.stringify(ref)).not.toContain(SECRET);
	});

	it("does not leave the plaintext on disk", async () => {
		// Sealed at rest. A store that wrote the record before encrypting, or
		// left its temp file behind, would put the bearer in HOBO_HOME.
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store));
		const actions = join(dir, "claims/actions");
		for (const entry of readdirSync(actions)) {
			expect(readFileSync(join(actions, entry), "utf8")).not.toContain(SECRET);
		}
	});

	it("leaves no temporary file behind", async () => {
		// The write is temp-then-rename; a leftover .tmp would be a sealed record
		// nothing will ever expire.
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store));
		expect(
			readdirSync(join(dir, "claims/actions")).filter((n) =>
				n.endsWith(".tmp"),
			),
		).toEqual([]);
	});

	it("refuses an action with no positive expiry", async () => {
		// An action that never expires is a standing credential.
		const store = createFileOneTimeActionStore({ home: home() });
		expect(
			await refusal(() => store.put(action(store, { expiresAt: 0 }))),
		).toMatch(/expiry after now/u);
		expect(
			await refusal(() => store.put(action(store, { expiresAt: -1 }))),
		).toMatch(/expiry after now/u);
	});
});

describe("refusing to be an oracle", () => {
	it("gives the same answer for an unknown id and a mismatched session", async () => {
		// The property that matters. If these differed, a holder of one action
		// could enumerate which ids exist and which field they mismatch on.
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		const unknown = await refusal(() =>
			store.redeem(redemption(store, { id: "act-does-not-exist" })),
		);
		const mismatched = await refusal(() =>
			store.redeem(redemption(store, { namespace: "project-a/session-b" })),
		);
		expect(unknown).toBe(mismatched);
		expect(unknown).toMatch(/not redeemable/u);
	});

	it("answers identically for every mismatched field", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		const answers = new Set<string>();
		for (const field of [
			{ tenant: "other" },
			{ namespace: "other" },
			{ audience: "other" },
		]) {
			answers.add(await refusal(() => store.redeem(redemption(store, field))));
		}
		expect(answers.size).toBe(1);
	});

	it("refuses a principal derived from another owner key", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({
			home: dir,
			key: Buffer.alloc(32, 1).toString("base64"),
		});
		await store.put(action(store));
		const stranger = createFileOneTimeActionStore({
			home: home(),
			key: Buffer.alloc(32, 2).toString("base64"),
		});
		expect(
			await refusal(() =>
				store.redeem({
					...redemption(store),
					principal: redemption(stranger).principal,
				}),
			),
		).toMatch(/not redeemable/u);
		expect((await store.redeem(redemption(store))).value).toBe(SECRET);
	});

	it("refuses a principal this store did not issue, even under the same key", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store));
		const twin = createFileOneTimeActionStore({ home: dir });
		expect(
			await refusal(() =>
				store.redeem({
					...redemption(store),
					principal: redemption(twin).principal,
				}),
			),
		).toMatch(/not redeemable/u);
		await expect(store.put(action(twin))).rejects.toThrow(/current owner/u);
	});

	it("denies a record sealed before actions carried an owner", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store));
		const path = join(dir, "claims/actions/act-1.json");
		const { owner: _owner, ...unowned } = JSON.parse(
			readFileSync(path, "utf8"),
		);
		writeFileSync(path, JSON.stringify(unowned));
		expect(await refusal(() => store.redeem(redemption(store)))).toMatch(
			/not redeemable/u,
		);
	});

	it("does not consume the action when it denies", async () => {
		// A denial that burned the action would let anyone destroy a pending
		// claim by guessing its id.
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		await refusal(() => store.redeem(redemption(store, { audience: "other" })));
		expect((await store.redeem(redemption(store))).value).toBe(SECRET);
	});

	it("denies another session's redeemed or expired action without saying which", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store, { id: "used" }));
		await store.redeem(redemption(store, { id: "used" }));
		await store.put(action(store, { id: "late", expiresAt: 5_000 }));
		for (const id of ["used", "late"])
			expect(
				await refusal(() =>
					store.redeem(
						redemption(store, {
							id,
							namespace: "project-a/session-b",
							now: 6_000,
						}),
					),
				),
			).toMatch(/not redeemable/u);
		expect(readdirSync(join(dir, "claims/actions"))).toContain("late.json");
	});

	it("refuses an id that is empty or not well-formed text", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		for (const id of ["", "claim\ud800"]) {
			expect(await refusal(() => store.put(action(store, { id })))).toMatch(
				/non-empty, well-formed text/u,
			);
		}
	});
});

describe("ids that cannot be a file name", () => {
	const IDS = [
		"my-site#claim-url",
		"my-site#claim",
		"my-site%23claim-url",
		"../escape",
		"a/b",
		".hidden",
		"x".repeat(5_000),
		"site-é",
		"site-e\u0301",
	];

	it("keeps each one apart, inside the store's own directory", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		for (const id of IDS)
			await store.put(action(store, { id, value: `value of ${id}` }));
		expect(readdirSync(join(dir, "claims/actions"))).toHaveLength(IDS.length);
		expect(readdirSync(join(dir, "claims"))).toEqual(["action-key", "actions"]);

		const later = createFileOneTimeActionStore({ home: dir });
		for (const id of IDS)
			expect(await later.redeem(redemption(later, { id }))).toEqual({
				id,
				value: `value of ${id}`,
			});
	});

	it("never shares a file with an id that spells out the encoded name", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store, { id: "my-site#claim-url" }));
		const [encoded = ""] = readdirSync(join(dir, "claims/actions"));
		const spelled = encoded.replace(/\.json$/u, "");
		expect(
			await refusal(() => store.redeem(redemption(store, { id: spelled }))),
		).toMatch(/not redeemable/u);
	});

	it("keeps the file name of an id that already was one", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store));
		expect(readdirSync(join(dir, "claims/actions"))).toEqual(["act-1.json"]);
	});

	it("revokes one, used or not", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		for (const id of ["a#used", "a#unused"])
			await store.put(action(store, { id }));
		await store.redeem(redemption(store, { id: "a#used" }));
		for (const id of ["a#used", "a#unused"]) await store.revoke(id);
		expect(readdirSync(join(dir, "claims/actions"))).toEqual([]);
	});

	it("audits an expired one by its own id, and an older record by its file name", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store, { id: "a#late", expiresAt: 5_000 }));
		await store.put(action(store, { id: "older", expiresAt: 5_000 }));
		const path = join(dir, "claims/actions/older.json");
		const { id: _id, ...older } = JSON.parse(readFileSync(path, "utf8"));
		writeFileSync(path, JSON.stringify(older));
		expect(await store.expire(6_000)).toBe(2);
		expect(
			store
				.audit()
				.filter((entry) => entry.outcome === "expired")
				.map((entry) => entry.id)
				.sort(),
		).toEqual(["a#late", "older"]);
	});
});

describe("single use", () => {
	it("refuses the second redemption as a replay, not a denial", async () => {
		// Distinct from the oracle case on purpose: once the caller has proven it
		// holds a matching action, "you already used this" is information it is
		// entitled to and needs, because the remedy differs.
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		await store.redeem(redemption(store));
		expect(await refusal(() => store.redeem(redemption(store)))).toMatch(
			/already redeemed/u,
		);
	});

	it("records the replay attempt in the audit", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		await store.redeem(redemption(store));
		await refusal(() => store.redeem(redemption(store)));
		expect(store.audit().map((entry) => entry.outcome)).toContain("replayed");
	});

	it("allows repeated redemption when the action is not single use", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store, { singleUse: false }));
		expect((await store.redeem(redemption(store))).value).toBe(SECRET);
		expect((await store.redeem(redemption(store))).value).toBe(SECRET);
	});
});

describe("expiry", () => {
	it("refuses an action past its expiry with a distinct code", async () => {
		// Distinguishable from a denial because the remedy is different: ask for
		// a fresh action rather than check your credentials.
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store, { expiresAt: 5_000 }));
		expect(
			await refusal(() => store.redeem(redemption(store, { now: 5_000 }))),
		).toMatch(/expired/u);
	});

	it("removes the expired record rather than leaving it readable", async () => {
		const dir = home();
		const store = createFileOneTimeActionStore({ home: dir });
		await store.put(action(store, { expiresAt: 5_000 }));
		await refusal(() => store.redeem(redemption(store, { now: 6_000 })));
		expect(readdirSync(join(dir, "claims/actions"))).toEqual([]);
	});

	it("sweeps only the actions that are past due", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store, { id: "old", expiresAt: 1_000 }));
		await store.put(action(store, { id: "new", expiresAt: FUTURE }));
		expect(await store.expire(2_000)).toBe(1);
		expect((await store.redeem(redemption(store, { id: "new" }))).value).toBe(
			SECRET,
		);
	});

	it("reports zero when nothing is due", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		expect(await store.expire(2_000)).toBe(0);
	});
});

describe("revocation", () => {
	it("makes a live action unredeemable", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		await store.revoke("act-1");
		expect(await refusal(() => store.redeem(redemption(store)))).toMatch(
			/not redeemable/u,
		);
	});

	it("clears the redeemed marker too, so the id can be reused", async () => {
		// Revoking only the live file would leave the tombstone, and a later
		// action under the same id would report itself already redeemed.
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		await store.redeem(redemption(store));
		await store.revoke("act-1");
		await store.put(action(store));
		expect((await store.redeem(redemption(store))).value).toBe(SECRET);
	});

	it("is quiet about an id that was never stored", async () => {
		// Revocation is idempotent cleanup; throwing here would make a retry
		// after a partial failure harder than it needs to be.
		const store = createFileOneTimeActionStore({ home: home() });
		await expect(store.revoke("never-stored")).resolves.toBeUndefined();
	});
});

describe("the audit trail", () => {
	it("never records the bearer value", async () => {
		// The point of sealing the value at rest is defeated if redeeming it
		// writes it to a log.
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		await store.redeem(redemption(store));
		await refusal(() => store.redeem(redemption(store)));
		await refusal(() => store.redeem(redemption(store, { id: "other-id" })));
		expect(JSON.stringify(store.audit())).not.toContain(SECRET);
	});

	it("records an outcome for each step", async () => {
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		await store.redeem(redemption(store));
		expect(store.audit().map((entry) => entry.outcome)).toEqual([
			"stored",
			"redeemed",
		]);
	});

	it("hands back a copy rather than the live log", async () => {
		// A caller that filtered it in place would erase the store's own record.
		const store = createFileOneTimeActionStore({ home: home() });
		await store.put(action(store));
		expect(store.audit()).not.toBe(store.audit());
	});
});

describe("the sealing key", () => {
	it("refuses to switch away from an existing local key", async () => {
		const dir = home();
		const original = createFileOneTimeActionStore({ home: dir });
		await original.put(action(original));
		expect(() =>
			createFileOneTimeActionStore({
				home: dir,
				key: Buffer.alloc(32, 7).toString("base64"),
			}),
		).toThrow(/key.*does not match/i);
		expect((await original.redeem(redemption(original))).value).toBe(SECRET);
	});

	it("does not consume an action when the supplied key cannot decrypt it", async () => {
		const dir = home();
		const original = createFileOneTimeActionStore({
			home: dir,
			key: Buffer.alloc(32, 1).toString("base64"),
		});
		await original.put(action(original));
		const wrong = createFileOneTimeActionStore({
			home: dir,
			key: Buffer.alloc(32, 2).toString("base64"),
		});
		await expect(wrong.redeem(redemption(wrong))).rejects.toThrow();
		expect((await original.redeem(redemption(original))).value).toBe(SECRET);
	});

	it("survives the process that created it", async () => {
		// The whole reason this store is on disk: the human performs the ceremony
		// later, quite possibly after a restart.
		const dir = home();
		const first = createFileOneTimeActionStore({ home: dir });
		await first.put(action(first));
		const second = createFileOneTimeActionStore({ home: dir });
		expect((await second.redeem(redemption(second))).value).toBe(SECRET);
	});

	it("is not regenerated when one already exists", async () => {
		// Regenerating would silently orphan every stored action -- they would
		// still be there, and none of them would decrypt.
		const dir = home();
		createFileOneTimeActionStore({ home: dir });
		const before = readFileSync(join(dir, "claims/action-key"), "utf8");
		createFileOneTimeActionStore({ home: dir });
		expect(readFileSync(join(dir, "claims/action-key"), "utf8")).toBe(before);
	});

	it("is owner-only on disk", async () => {
		const dir = home();
		createFileOneTimeActionStore({ home: dir });
		expect(statSync(join(dir, "claims/action-key")).mode & 0o077).toBe(0);
	});

	it("refuses a malformed key rather than replacing it", async () => {
		// Replacing it would destroy every pending claim without saying so. The
		// refusal names the tradeoff so an operator makes that call knowingly.
		const dir = home();
		mkdirSync(join(dir, "claims"), { recursive: true });
		writeFileSync(join(dir, "claims/action-key"), "dG9vLXNob3J0");
		expect(
			await refusal(async () => createFileOneTimeActionStore({ home: dir })),
		).toMatch(/malformed/u);
		expect(existsSync(join(dir, "claims/action-key"))).toBe(true);
	});
});
