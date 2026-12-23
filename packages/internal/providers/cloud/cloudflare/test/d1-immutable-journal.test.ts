import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
	createImmutableJournal,
	type ImmutableJournalMember,
} from "@hobo/economics-backend-routing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	assertD1ImmutableJournalReplicaWiring,
	createD1ImmutableJournalReplica,
	type D1ImmutableJournalCharge,
	type D1ImmutableJournalOptions,
	d1ImmutableJournalReplicaIdentity,
} from "../src/d1-immutable-journal.js";

class D1Provider {
	readonly databases = new Map<string, DatabaseSync>();
	readonly charges: D1ImmutableJournalCharge[] = [];
	readonly offline = new Set<string>();
	primary = true;
	deny = false;
	loseUpdate = false;
	loseCreate = false;
	answer: ((sql: string) => Response | undefined) | undefined;
	private pause: { enter: () => void; wait: Promise<void> } | undefined;
	private pauseDocument: { enter: () => void; wait: Promise<void> } | undefined;
	pauseUpdate() {
		let enter = () => {},
			release = () => {};
		const started = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.pause = { enter, wait };
		return { started, release };
	}
	pauseDocumentInsert() {
		let enter = () => {},
			release = () => {};
		const started = new Promise<void>((resolve) => {
			enter = resolve;
		});
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.pauseDocument = { enter, wait };
		return { started, release };
	}
	readonly fetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const databaseId = url.pathname.split("/").at(-2) ?? "";
		const db = this.databases.get(databaseId);
		if (!db || this.offline.has(databaseId)) throw new Error("D1 unavailable");
		const body = z.string().safeParse(init?.body);
		if (init?.redirect !== "manual" || !body.success)
			throw new Error("unsafe request");
		const request = z
			.object({ sql: z.string(), params: z.array(z.string()) })
			.parse(JSON.parse(body.data));
		const answer = this.answer?.(request.sql);
		if (answer) return answer;
		if (
			/^INSERT\b/u.test(request.sql) &&
			request.params[0]?.startsWith("doc:") &&
			this.pauseDocument
		) {
			const pause = this.pauseDocument;
			this.pauseDocument = undefined;
			pause.enter();
			await pause.wait;
		}
		if (/^UPDATE\b/u.test(request.sql) && this.pause) {
			const pause = this.pause;
			this.pause = undefined;
			pause.enter();
			await pause.wait;
		}
		try {
			const stmt = db.prepare(request.sql);
			stmt.setReturnArrays(true);
			const rows = stmt.all(...request.params);
			if (/^CREATE TABLE\b/u.test(request.sql) && this.loseCreate) {
				this.loseCreate = false;
				throw new Error("lost response");
			}
			if (/^UPDATE\b/u.test(request.sql) && this.loseUpdate) {
				this.loseUpdate = false;
				throw new Error("lost response");
			}
			return new Response(
				JSON.stringify({
					success: true,
					result: [
						{
							success: true,
							meta: {
								served_by_primary: this.primary,
								rows_read: 1,
								rows_written: /^SELECT\b/u.test(request.sql) ? 0 : 1,
							},
							results: { rows },
						},
					],
				}),
				{ status: 200 },
			);
		} catch (error) {
			if (error instanceof Error && error.message === "lost response")
				throw error;
			return new Response(JSON.stringify({ success: false }), { status: 400 });
		}
	};
	close() {
		for (const db of this.databases.values()) db.close();
	}
}
async function fixture(
	options: { loseCreate?: boolean; maxEntries?: number } = {},
) {
	const maxEntries = options.maxEntries ?? 32;
	const provider = new D1Provider();
	provider.loseCreate = options.loseCreate ?? false;
	const accountId = "0123456789abcdef0123456789abcdef";
	const members: ImmutableJournalMember[] = ["1", "2", "3"].map((id) => ({
		id: `d${id}`,
		provider: "cloudflare",
		accountId,
		resourceId: `${id.repeat(8)}-2222-4333-8444-555555555555`,
		incarnation: `inc-${id}`,
	}));
	const anchor = JSON.stringify({
		contract: "hobo.immutable-journal-anchor/v1",
		fleetId: "journal",
		members,
	});
	const anchorDigest = createHash("sha256").update(anchor).digest("hex");
	const wirings: D1ImmutableJournalOptions[] = [];
	const voters = members.map((member) => {
		provider.databases.set(member.resourceId, new DatabaseSync(":memory:"));
		const wiring: D1ImmutableJournalOptions = {
			member,
			fleetId: "journal",
			members,
			anchorDigest,
			initializationId: `init-${member.id}`,
			accountId,
			databaseId: member.resourceId,
			maxEntries,
			maxLogBytes: 16_000,
			maxDocumentBytes: 32_000,
			maxRequestBytes: 100_000,
			maxResponseBytes: 100_000,
			maxRowsPerQuery: 32,
			maxStorageOverheadBytes: 4096,
			fetchImpl: provider.fetch,
			resolveToken: async () => "scoped-token",
			authorize: async (charge) => {
				provider.charges.push(charge);
				if (provider.deny) throw new Error("budget denied");
				return async () => {};
			},
		};
		wirings.push(wiring);
		return createD1ImmutableJournalReplica(wiring);
	});
	for (const voter of voters) await voter.initializeFresh(async () => {});
	const journal = createImmutableJournal({
		fleetId: "journal",
		members,
		anchorDigest,
		replicas: voters.map((voter) => voter.replica),
		maxEntryBytes: 1024,
		maxEntries,
		authorize: async () => {},
	});
	await journal.bootstrap(async () => {});
	return { provider, members, voters, journal, wirings, anchorDigest };
}

describe("bounded D1 immutable journal voter", () => {
	it("pins provider identity and its exact credential, transport and budget callbacks", async () => {
		const f = await fixture();
		try {
			const voter = f.voters[0],
				wiring = f.wirings[0];
			if (!voter || !wiring) throw new Error("missing voter");
			expect(d1ImmutableJournalReplicaIdentity(voter.replica)).toMatchObject({
				member: f.members[0],
				anchorDigest: f.anchorDigest,
				table: expect.stringMatching(/^hobo_journal_/u),
			});
			expect(() =>
				assertD1ImmutableJournalReplicaWiring(voter.replica, wiring),
			).not.toThrow();
			expect(() =>
				assertD1ImmutableJournalReplicaWiring(voter.replica, {
					...wiring,
					authorize: async () => async () => {},
				}),
			).toThrow();
			expect(() =>
				d1ImmutableJournalReplicaIdentity({ ...voter.replica }),
			).toThrow();
		} finally {
			f.provider.close();
		}
	});
	it("uses primary SQL and a majority when one provider database is unavailable", async () => {
		const f = await fixture();
		try {
			await f.journal.append("first", "one", 0);
			f.provider.offline.add(f.members[0]?.resourceId ?? "");
			await f.journal.append("second", "two", 1);
			expect((await f.journal.read()).map((entry) => entry.value)).toEqual([
				"one",
				"two",
			]);
			expect(
				f.provider.charges.some(
					(charge) =>
						charge.operation === "write" &&
						charge.maxAdditionalStorageBytes > 4096,
				),
			).toBe(true);
		} finally {
			f.provider.close();
		}
	});
	it("recovers a committed update after its response is lost", async () => {
		const f = await fixture();
		try {
			f.provider.loseUpdate = true;
			await f.journal.append("once", "payload", 0);
			expect((await f.journal.read()).map((entry) => entry.value)).toEqual([
				"payload",
			]);
		} finally {
			f.provider.close();
		}
	});
	it("resumes a fresh table after the create response was lost", async () => {
		const f = await fixture({ loseCreate: true });
		try {
			expect(f.provider.loseCreate).toBe(false);
			await f.journal.append("after-restart", "payload", 0);
			expect(await f.journal.read()).toHaveLength(1);
		} finally {
			f.provider.close();
		}
	});
	it("rejects a persisted log that omits a required scalar field", async () => {
		const f = await fixture();
		try {
			const replica = f.voters[0]?.replica;
			const database = f.provider.databases.get(f.members[0]?.resourceId ?? "");
			if (!replica || !database) throw new Error("missing voter");
			const table = d1ImmutableJournalReplicaIdentity(replica).table;
			database
				.prepare(
					`UPDATE ${table} SET value=json_remove(value, '$.entries[0].sealed') WHERE key='log'`,
				)
				.run();
			await expect(replica.read()).rejects.toThrow("identity-unverified");
		} finally {
			f.provider.close();
		}
	});
	it("fences a delayed conditional write after another entry wins", async () => {
		const f = await fixture();
		try {
			const replica = f.voters[0]?.replica;
			if (!replica) throw new Error("missing voter");
			const genesis = (await replica.read())[0];
			if (!genesis) throw new Error("missing genesis");
			const previous = genesis.reason.split(":")[2];
			const a = "left-document",
				b = "right-document";
			const da = createHash("sha256").update(a).digest("hex"),
				db = createHash("sha256").update(b).digest("hex");
			await replica.writeDocument(da, a);
			await replica.writeDocument(db, b);
			const late = { ...genesis, epoch: 2, reason: `j:${previous}:${da}` };
			const winner = { ...genesis, epoch: 2, reason: `j:${previous}:${db}` };
			const pause = f.provider.pauseUpdate();
			const pending = replica.accept(late);
			await pause.started;
			expect(await replica.accept(winner)).toBe("accepted");
			pause.release();
			expect(await pending).toBe("conflict");
			expect((await replica.read()).at(-1)?.reason).toBe(winner.reason);
		} finally {
			f.provider.close();
		}
	});
	it("rejects a document INSERT delayed until after the receiver seals the generation", async () => {
		const f = await fixture();
		let release = () => {};
		try {
			const replica = f.voters[0]?.replica;
			if (!replica) throw new Error("missing voter");
			const head = (await replica.read()).at(-1);
			const digest = head?.reason.split(":")[2];
			if (!head || !digest) throw new Error("missing journal head");
			const body = "delayed-document";
			const documentDigest = createHash("sha256").update(body).digest("hex");
			const paused = f.provider.pauseDocumentInsert();
			release = paused.release;
			const pending = replica.writeDocument(documentDigest, body);
			await paused.started;
			expect(
				await replica.seal({ transitionId: "stop", epoch: head.epoch, digest }),
			).toBe("sealed");
			paused.release();
			await expect(pending).rejects.toThrow("generation-sealed");
			expect(await replica.readDocument(documentDigest)).toBeUndefined();
		} finally {
			release();
			f.provider.close();
		}
	});
	it("seals an exact head and fences a delayed append across a lost seal response", async () => {
		const f = await fixture();
		try {
			const replica = f.voters[0]?.replica;
			if (!replica) throw new Error("missing voter");
			const genesis = (await replica.read())[0];
			if (!genesis) throw new Error("missing genesis");
			const previous = genesis.reason.split(":")[2];
			if (!previous) throw new Error("missing digest");
			const body = "delayed-document",
				nextDigest = createHash("sha256").update(body).digest("hex");
			await replica.writeDocument(nextDigest, body);
			const delayed = {
				...genesis,
				epoch: 2,
				reason: `j:${previous}:${nextDigest}`,
			};
			const seal = { transitionId: "rollover-1", epoch: 1, digest: previous };
			const pause = f.provider.pauseUpdate();
			const pending = replica.accept(delayed);
			await pause.started;
			f.provider.loseUpdate = true;
			expect(await replica.seal(seal)).toBe("duplicate");
			pause.release();
			await expect(pending).rejects.toThrow("generation-sealed");
			expect(await replica.seal(seal)).toBe("duplicate");
			expect(
				await replica.seal({ ...seal, transitionId: "rollover-other" }),
			).toBe("conflict");
			await expect(replica.accept(delayed)).rejects.toThrow(
				"generation-sealed",
			);
			await expect(
				replica.writeDocument(nextDigest, body),
			).resolves.toBeUndefined();
			const absent = "new-after-seal";
			await expect(
				replica.writeDocument(
					createHash("sha256").update(absent).digest("hex"),
					absent,
				),
			).rejects.toThrow("generation-sealed");
			expect(await replica.read()).toHaveLength(1);
		} finally {
			f.provider.close();
		}
	});
	it("reports a full voter as at its retention limit and keeps it sealable", async () => {
		const f = await fixture({ maxEntries: 1 });
		try {
			const replica = f.voters[0]?.replica;
			if (!replica) throw new Error("missing voter");
			const genesis = (await replica.read())[0];
			const head = genesis?.reason.split(":")[2];
			if (!genesis || !head) throw new Error("missing genesis");
			const digestOf = (value: string) =>
				createHash("sha256").update(value).digest("hex");
			const second = digestOf("second");
			await replica.writeDocument(second, "second");
			expect(
				await replica.accept({
					...genesis,
					epoch: 2,
					reason: `j:${head}:${second}`,
				}),
			).toBe("accepted");
			const third = digestOf("third");
			await replica.writeDocument(third, "third");
			await expect(
				replica.accept({
					...genesis,
					epoch: 3,
					reason: `j:${second}:${third}`,
				}),
			).rejects.toThrow("retention-limit");
			expect(await replica.read()).toHaveLength(2);
			expect(
				await replica.seal({
					transitionId: "rollover-full",
					epoch: 2,
					digest: second,
				}),
			).toBe("sealed");
		} finally {
			f.provider.close();
		}
	});
	it("refuses lost state, unverified primary, and denied funding", async () => {
		const f = await fixture();
		try {
			const replica = f.voters[0]?.replica,
				database = f.provider.databases.get(f.members[0]?.resourceId ?? "");
			if (!replica || !database) throw new Error("missing voter");
			f.provider.primary = false;
			await expect(replica.read()).rejects.toThrow("primary-unverified");
			f.provider.primary = true;
			f.provider.deny = true;
			await expect(replica.read()).rejects.toThrow("authorization-unavailable");
			f.provider.deny = false;
			const names = database
				.prepare("SELECT name FROM sqlite_master WHERE type='table'")
				.all();
			const table = z
				.string()
				.regex(/^hobo_journal_[a-f0-9]{32}$/u)
				.safeParse(names[0]?.name);
			if (!table.success) throw new Error("missing table");
			database.exec(`DELETE FROM ${table.data} WHERE key='log'`);
			await expect(replica.read()).rejects.toThrow("identity-unverified");
			await expect(
				f.voters[0]?.initializeFresh(async () => {
					throw new Error("already enrolled");
				}),
			).rejects.toThrow("freshness-unverified");
		} finally {
			f.provider.close();
		}
	});

	async function firstVoter() {
		const f = await fixture();
		const voter = f.voters[0],
			wiring = f.wirings[0],
			database = f.provider.databases.get(f.members[0]?.resourceId ?? "");
		if (!voter || !wiring || !database) throw new Error("missing voter");
		const { replica } = voter;
		const genesis = (await replica.read())[0];
		const head = genesis?.reason.split(":")[2];
		if (!genesis || !head) throw new Error("missing genesis");
		const { table } = d1ImmutableJournalReplicaIdentity(replica);
		return { ...f, voter, wiring, database, replica, genesis, head, table };
	}
	const digestOf = (value: string) =>
		createHash("sha256").update(value).digest("hex");
	const d1Answer = (rows: unknown[][], rowsRead = 1) =>
		Response.json({
			success: true,
			result: [
				{
					success: true,
					meta: {
						served_by_primary: true,
						rows_read: rowsRead,
						rows_written: 0,
					},
					results: { rows },
				},
			],
		});

	it.each([
		[
			"a link to another predecessor",
			"json_set(value,'$.entries[0].reason','j:" +
				"a".repeat(64) +
				":" +
				"b".repeat(64) +
				"')",
			"invalid-log",
		],
		[
			"an entry decided by someone else",
			"json_set(value,'$.entries[0].decidedBy','operator')",
			"invalid-log",
		],
		[
			"an unusable member name",
			"json_set(value,'$.entries[0].target','')",
			"invalid-log",
		],
		[
			"more bytes than a log may hold",
			"value || printf('%16000s','')",
			"invalid-log",
		],
		[
			"another fleet's identity",
			"json_set(value,'$.fleetId','other')",
			"identity-unverified",
		],
		[
			"a seal over an epoch it does not hold",
			"json_set(value,'$.seal',json_object('transitionId','stop','epoch',2,'digest','" +
				"a".repeat(64) +
				"'))",
			"invalid-seal",
		],
	])("refuses a stored log with %s", async (_case, tampered, reason) => {
		const f = await firstVoter();
		try {
			f.database.exec(
				`UPDATE ${f.table} SET value=${tampered} WHERE key='log'`,
			);
			await expect(f.replica.read()).rejects.toMatchObject({ reason });
		} finally {
			f.provider.close();
		}
	});

	it("refuses a stored document that is not the one its digest names", async () => {
		const f = await firstVoter();
		try {
			const value = digestOf("original");
			await f.replica.writeDocument(value, "original");
			f.database.exec(
				`UPDATE ${f.table} SET value='changed' WHERE key='doc:${value}'`,
			);
			await expect(f.replica.readDocument(value)).rejects.toMatchObject({
				reason: "invalid-document",
			});
		} finally {
			f.provider.close();
		}
	});

	it("reports what a provider answer leaves unknown, and changes nothing", async () => {
		const f = await firstVoter();
		try {
			const document = digestOf("next");
			await f.replica.writeDocument(document, "next");
			const append = () =>
				f.replica.accept({
					...f.genesis,
					epoch: 2,
					reason: `j:${f.head}:${document}`,
				});
			const seal = () =>
				f.replica.seal({ transitionId: "stop", epoch: 1, digest: f.head });
			const failed = () => new Response("{}", { status: 503 });
			const toUpdates = (answer: () => Response) => (sql: string) =>
				sql.startsWith("UPDATE") ? answer() : undefined;

			f.provider.answer = failed;
			await expect(f.replica.read()).rejects.toMatchObject({
				reason: "read-unavailable",
			});
			f.provider.answer = () => d1Answer([], 33);
			await expect(f.replica.read()).rejects.toMatchObject({
				reason: "capacity-exceeded",
			});
			for (const write of [append, seal]) {
				f.provider.answer = toUpdates(failed);
				await expect(write()).rejects.toMatchObject({
					reason: "write-outcome-unknown",
				});
				f.provider.answer = toUpdates(() => d1Answer([[2]]));
				await expect(write()).rejects.toMatchObject({
					reason: "invalid-response",
				});
			}
			f.provider.answer = (sql) =>
				sql.startsWith("INSERT") ? failed() : undefined;
			await expect(
				f.replica.writeDocument(digestOf("lost"), "lost"),
			).rejects.toMatchObject({ reason: "write-outcome-unknown" });

			f.provider.answer = undefined;
			expect(await f.replica.read()).toEqual([f.genesis]);
			expect(await append()).toBe("accepted");
		} finally {
			f.provider.close();
		}
	});

	it("refuses malformed calls and entries that do not extend the log", async () => {
		const f = await firstVoter();
		try {
			const { replica, genesis, head } = f;
			const next = { ...genesis, reason: `j:${head}:${digestOf("absent")}` };
			const refused = [
				[() => replica.read(0), "invalid-limit"],
				[() => replica.read(34), "invalid-limit"],
				[() => replica.accept({ ...genesis, epoch: 0 }), "invalid-assignment"],
				[() => replica.accept({ ...next, epoch: 2 }), "document-unavailable"],
				[() => replica.readDocument("head"), "invalid-digest"],
				[() => replica.writeDocument(head, "other"), "invalid-document"],
				[
					() => replica.seal({ transitionId: "", epoch: 1, digest: head }),
					"invalid-seal",
				],
			] as const;
			for (const [call, reason] of refused)
				await expect(call()).rejects.toMatchObject({ reason });
			expect(await replica.accept({ ...next, epoch: 3 })).toBe("gap");
			expect(
				await replica.seal({
					transitionId: "stop",
					epoch: 1,
					digest: digestOf("another head"),
				}),
			).toBe("conflict");
			expect(await replica.read()).toEqual([genesis]);
		} finally {
			f.provider.close();
		}
	});

	it("sends nothing without a usable credential or within an unsafe configuration", async () => {
		const f = await firstVoter();
		try {
			f.provider.answer = () => {
				throw new Error("a request was sent");
			};
			const credentials = [
				async () => "",
				async () => "token\r\nx-injected: 1",
				async () => {
					throw new Error("store locked");
				},
			];
			for (const resolveToken of credentials) {
				const { replica } = createD1ImmutableJournalReplica({
					...f.wiring,
					resolveToken,
				});
				await expect(replica.read()).rejects.toMatchObject({
					reason: "credential-unavailable",
				});
			}
			const { replica } = createD1ImmutableJournalReplica({
				...f.wiring,
				maxRequestBytes: 1024,
			});
			const body = "x".repeat(2048);
			f.provider.answer = undefined;
			await expect(
				replica.writeDocument(digestOf(body), body),
			).rejects.toMatchObject({ reason: "request-too-large" });
			for (const unsafe of [
				{ anchorDigest: "a".repeat(64) },
				{ members: f.members.slice(0, 2) },
				{ databaseId: f.members[1]?.resourceId ?? "" },
				{ maxLogBytes: 500_001 },
			])
				expect(() =>
					createD1ImmutableJournalReplica({ ...f.wiring, ...unsafe }),
				).toThrow("invalid-configuration");
		} finally {
			f.provider.close();
		}
	});

	it("does not adopt a table of another shape as a fresh journal", async () => {
		const f = await firstVoter();
		try {
			f.database.exec(
				`DROP TABLE ${f.table}; CREATE TABLE ${f.table} (key TEXT, value TEXT)`,
			);
			await expect(
				f.voter.initializeFresh(async () => {}),
			).rejects.toMatchObject({ reason: "schema-unverified" });
		} finally {
			f.provider.close();
		}
	});
});
