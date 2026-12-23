import { randomUUID } from "node:crypto";
import { JournalConflictError } from "@hobo/data-core";
import {
	createPgExecutor,
	createPostgresEngine,
	quoteIdentifier,
} from "@hobo/data-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	defineUpgradeRollout,
	runUpgradeRollout,
	type UpgradeRolloutJournal,
	type UpgradeRolloutPlanInput,
	type UpgradeRolloutPorts,
	type UpgradeRolloutYard,
} from "../src/index.js";
import {
	ControllerProcess,
	FROM_RELEASE,
	LeaseHeld,
	manualClock,
	ProcessDied,
	preflightRequest,
	TARGET_RELEASE,
} from "./support/rollout-fleet.js";

const LIVE_URL = process.env.HOBO_TEST_POSTGRES_URL;
const YARDS = ["canary", "yard-a", "yard-b", "yard-c"] as const;
const RELEASE_READS = new Map([
	[FROM_RELEASE, "SELECT id, email FROM checkout"],
	[TARGET_RELEASE, "SELECT id, requester_ref FROM checkout"],
]);

interface LiveDatabase {
	readonly name: string;
	readonly pool: pg.Pool;
}

function poolFor(database: string): pg.Pool {
	const url = new URL(LIVE_URL ?? "");
	url.pathname = `/${database}`;
	const pool = new pg.Pool({ connectionString: url.toString(), max: 6 });
	pool.on("error", () => {});
	return pool;
}

function postgresJournal(pool: pg.Pool): UpgradeRolloutJournal {
	return {
		async count(stream) {
			const { rows } = await pool.query(
				"SELECT coalesce(max(seq) + 1, 0) AS count FROM facts WHERE stream = $1",
				[stream],
			);
			return rows[0].count;
		},
		async load(stream) {
			const found = await pool.query(
				"SELECT type, data FROM facts WHERE stream = $1 ORDER BY seq",
				[stream],
			);
			return found.rows.map(({ type, data }) => ({ type, data }));
		},
		async append(stream, fact, expectedCount) {
			const written = await pool.query(
				`INSERT INTO facts (stream, seq, type, data)
				SELECT $1::text, $2::integer, $3::text, $4::jsonb
				WHERE (SELECT count(*) FROM facts WHERE stream = $1::text) = $2::integer
				ON CONFLICT DO NOTHING`,
				[stream, expectedCount, fact.type, JSON.stringify(fact.data)],
			);
			if (written.rowCount !== 1) {
				throw new JournalConflictError(stream, expectedCount);
			}
		},
	};
}

function liveYard(yardId: string): UpgradeRolloutYard {
	return {
		yardId,
		migrations: [
			{
				tenant: "acme",
				plan: {
					migrationId: "checkout-requester-ref",
					expand: ["ALTER TABLE checkout ADD COLUMN requester_ref text"],
					backfill: ["UPDATE checkout SET requester_ref = 'email:' || email"],
					contract: [
						"ALTER TABLE checkout ADD CONSTRAINT requester_ref_is_address CHECK (requester_ref LIKE 'email:%@%')",
						"ALTER TABLE checkout DROP COLUMN email",
					],
					verify: {
						afterBackfill:
							"SELECT id FROM checkout WHERE requester_ref IS NULL",
						afterContract:
							"SELECT id FROM checkout WHERE requester_ref IS NULL",
					},
					probes: {
						expand:
							"SELECT 1 AS missing WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'checkout' AND column_name = 'requester_ref')",
						backfill: "SELECT id FROM checkout WHERE requester_ref IS NULL",
						contract:
							"SELECT 1 AS remaining FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'checkout' AND column_name = 'email'",
					},
				},
			},
		],
	};
}

function livePlan(rolloutId: string): UpgradeRolloutPlanInput {
	return {
		rolloutId,
		targetRelease: TARGET_RELEASE,
		canary: liveYard("canary"),
		waves: [
			{
				yards: [liveYard("yard-a"), liveYard("yard-b")],
				maxParallelism: 2,
				failureBudget: 0,
			},
			{ yards: [liveYard("yard-c")], maxParallelism: 1, failureBudget: 0 },
		],
		soakMs: 300_000,
		upgradedYardsOnHalt: "roll-back",
	};
}

class LiveFleet {
	readonly clock = manualClock();
	readonly #admin: pg.Pool;
	readonly #databases = new Map<string, LiveDatabase>();
	readonly #prefix =
		`hobo_rollout_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

	constructor(admin: pg.Pool) {
		this.#admin = admin;
	}

	async open(): Promise<void> {
		await this.#create("control");
		await this.sql(
			"control",
			"CREATE TABLE facts (stream text, seq integer, type text NOT NULL, data jsonb NOT NULL, PRIMARY KEY (stream, seq))",
		);
		await this.sql(
			"control",
			"CREATE TABLE erasures (yard_id text, subject text, erased_at timestamptz)",
		);
		for (const yardId of YARDS) {
			await this.#create(yardId);
			await this.sql(
				yardId,
				"CREATE TABLE checkout (id text PRIMARY KEY, email text NOT NULL)",
			);
			await this.sql(
				yardId,
				"INSERT INTO checkout VALUES ('c1', 'ada@example.test'), ('c2', 'bob@example.test')",
			);
			await this.sql(yardId, "CREATE TABLE installed_release (version text)");
			await this.sql(yardId, "INSERT INTO installed_release VALUES ($1)", [
				FROM_RELEASE,
			]);
		}
	}

	async close(): Promise<void> {
		for (const { name, pool } of this.#databases.values()) {
			await pool.end();
			await this.#admin.query(
				`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`,
			);
		}
	}

	pool(name: string): pg.Pool {
		const database = this.#databases.get(name);
		if (database === undefined) throw new Error(`no database for ${name}`);
		return database.pool;
	}

	async sql(name: string, text: string, values: readonly string[] = []) {
		return (await this.pool(name).query(text, [...values])).rows;
	}

	async release(yardId: string): Promise<string> {
		const [row] = await this.sql(
			yardId,
			"SELECT version FROM installed_release",
		);
		return String(row?.version);
	}

	async erase(yardId: string, subject: string): Promise<void> {
		await this.sql(
			"control",
			"INSERT INTO erasures VALUES ($1, $2, $3::timestamptz)",
			[yardId, subject, this.clock.now()],
		);
		await this.sql(yardId, "DELETE FROM checkout WHERE id = $1", [subject]);
	}

	async describe(yardId: string) {
		return {
			release: await this.release(yardId),
			columns: await this.sql(
				yardId,
				"SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'checkout' ORDER BY ordinal_position",
			),
			constraints: await this.sql(
				yardId,
				"SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'public.checkout'::regclass AND contype IN ('p', 'c') ORDER BY 1",
			),
			rows: await this.sql(yardId, "SELECT * FROM checkout ORDER BY id"),
		};
	}

	ports(): UpgradeRolloutPorts {
		return {
			lease: async (rolloutId, run) => {
				const session = await this.pool("control").connect();
				try {
					const { rows } = await session.query(
						"SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held",
						[rolloutId],
					);
					if (rows[0].held !== true) throw new LeaseHeld();
					return await run();
				} finally {
					session.release(true);
				}
			},
			inspectYard: async (yardId) =>
				preflightRequest({ currentVersion: await this.release(yardId) }),
			bindMigration: ({ yardId }) => {
				const { schema } = createPostgresEngine({
					executor: createPgExecutor(this.pool(yardId)),
					schemaTables: ["checkout"],
					capture: false,
					clock: () => this.clock.now(),
				});
				if (schema === undefined) throw new Error("no schema port");
				return {
					port: schema,
					compatGate: async () => {
						const release = await this.release(yardId);
						return {
							gateId: `checkout-readers:${yardId}`,
							consumersOnSourceSchema:
								release === FROM_RELEASE ? [`checkout@${release}`] : [],
							verifiedAt: this.clock.now(),
						};
					},
				};
			},
			replayErasures: async ({ yardId }, { takenAt }) => {
				const erased = await this.sql(
					"control",
					"SELECT subject FROM erasures WHERE yard_id = $1 AND erased_at >= $2::timestamptz",
					[yardId, takenAt],
				);
				for (const { subject } of erased) {
					await this.sql(yardId, "DELETE FROM checkout WHERE id = $1", [
						subject,
					]);
				}
				return erased.length;
			},
			swapRelease: async ({ yardId, toRelease }) => {
				await this.sql(yardId, "UPDATE installed_release SET version = $1", [
					toRelease,
				]);
			},
			probeHealth: async ({ yardId, release }) => {
				await this.sql(yardId, RELEASE_READS.get(release) ?? "");
				return { healthy: (await this.release(yardId)) === release };
			},
			requestedHalt: () => undefined,
		};
	}

	async #create(name: string): Promise<void> {
		const database = `${this.#prefix}_${name.replaceAll("-", "_")}`;
		await this.#admin.query(`CREATE DATABASE ${quoteIdentifier(database)}`);
		this.#databases.set(name, { name: database, pool: poolFor(database) });
	}
}

describe.skipIf(!LIVE_URL)("upgrade rollout over PostgreSQL Yards", () => {
	let admin: pg.Pool;
	const fleets: LiveFleet[] = [];

	beforeAll(() => {
		admin = new pg.Pool({ connectionString: LIVE_URL, max: 2 });
	});

	afterAll(async () => {
		for (const fleet of fleets) await fleet.close();
		await admin.end();
	});

	async function openFleet(): Promise<LiveFleet> {
		const fleet = new LiveFleet(admin);
		fleets.push(fleet);
		await fleet.open();
		return fleet;
	}

	it("carries canary then waves to the new schema, across a controller crash", async () => {
		const fleet = await openFleet();
		const plan = defineUpgradeRollout(livePlan("live-clean"));
		const journal = postgresJournal(fleet.pool("control"));
		const crashing = new ControllerProcess(60, true);
		await expect(
			runUpgradeRollout({
				plan,
				ports: crashing.ports(fleet.ports()),
				journal: crashing.rolloutJournal(journal),
				migrationJournal: crashing.journal(journal),
				clock: fleet.clock,
			}),
		).rejects.toBeInstanceOf(ProcessDied);
		expect(await fleet.release("canary")).toBe(TARGET_RELEASE);
		expect(await fleet.release("yard-c")).toBe(FROM_RELEASE);

		const resumedPorts = fleet.ports();
		const competing = () =>
			runUpgradeRollout({
				plan,
				ports: fleet.ports(),
				journal,
				migrationJournal: journal,
				clock: fleet.clock,
			});
		let refusals = 0;
		const outcome = await runUpgradeRollout({
			plan,
			ports: {
				...resumedPorts,
				bindMigration: async (target) => {
					const binding = await resumedPorts.bindMigration(target);
					return {
						...binding,
						port: {
							...binding.port,
							applyPhase: async (phase, statements) => {
								await expect(competing()).rejects.toBeInstanceOf(LeaseHeld);
								refusals += 1;
								return binding.port.applyPhase(phase, statements);
							},
						},
					};
				},
			},
			journal: postgresJournal(fleet.pool("control")),
			migrationJournal: postgresJournal(fleet.pool("control")),
			clock: fleet.clock,
		});
		expect(outcome.status).toBe("completed");
		expect(refusals).toBeGreaterThan(0);
		for (const yardId of YARDS) {
			expect(await fleet.describe(yardId), yardId).toMatchObject({
				release: TARGET_RELEASE,
				columns: [{ column_name: "id" }, { column_name: "requester_ref" }],
				rows: [
					{ id: "c1", requester_ref: "email:ada@example.test" },
					{ id: "c2", requester_ref: "email:bob@example.test" },
				],
			});
		}
		const upgraded = await fleet.sql(
			"control",
			"SELECT data->>'yardId' AS yard_id FROM facts WHERE stream = 'live-clean' AND type = 'upgrade-rollout.YardUpgraded' ORDER BY seq",
		);
		expect(upgraded).toHaveLength(YARDS.length);
		expect(upgraded.at(0)).toEqual({ yard_id: "canary" });
		expect(upgraded.at(-1)).toEqual({ yard_id: "yard-c" });

		const contended = await Promise.allSettled(
			["one", "two"].map((id) =>
				journal.append(
					"contended",
					{ type: "upgrade-rollout.ControllerClaimed", data: { id } },
					0,
				),
			),
		);
		expect(contended.map((result) => result.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
	}, 60_000);

	it("returns every Yard to its original schema and data when a later Yard fails", async () => {
		const fleet = await openFleet();
		await fleet.sql(
			"yard-c",
			"INSERT INTO checkout VALUES ('c3', 'not-an-address')",
		);
		const before = new Map(
			await Promise.all(
				YARDS.map(
					async (yardId) => [yardId, await fleet.describe(yardId)] as const,
				),
			),
		);
		const journal = postgresJournal(fleet.pool("control"));
		const ports = fleet.ports();
		const outcome = await runUpgradeRollout({
			plan: defineUpgradeRollout(livePlan("live-failing")),
			ports: {
				...ports,
				async swapRelease(swap) {
					if (swap.yardId === "yard-c" && swap.toRelease === TARGET_RELEASE) {
						expect(await fleet.describe("canary")).toMatchObject({
							columns: [
								{ column_name: "id" },
								{ column_name: "requester_ref" },
							],
						});
						await fleet.erase("canary", "c2");
					}
					await ports.swapRelease(swap);
				},
			},
			journal,
			migrationJournal: journal,
			clock: fleet.clock,
		});
		expect(outcome).toMatchObject({
			status: "rolled-back",
			halt: { cause: "failure-budget" },
		});
		expect(outcome.yards.map(({ yardId, status }) => [yardId, status])).toEqual(
			YARDS.map((yardId) => [yardId, "rolled-back"]),
		);

		const canary = before.get("canary");
		expect(await fleet.describe("canary")).toEqual({
			...canary,
			rows: [{ id: "c1", email: "ada@example.test" }],
		});
		for (const yardId of ["yard-a", "yard-b", "yard-c"] as const) {
			expect(await fleet.describe(yardId), yardId).toEqual(before.get(yardId));
		}
		const rolledBack = await fleet.sql(
			"control",
			"SELECT data->>'yardId' AS yard_id FROM facts WHERE stream = 'live-failing' AND type = 'upgrade-rollout.YardRolledBack' ORDER BY seq",
		);
		expect(rolledBack.at(0)).toEqual({ yard_id: "yard-c" });
		expect(rolledBack.at(-1)).toEqual({ yard_id: "canary" });
	}, 60_000);

	it("restores and replays again on a rerun when erasures could not be replayed", async () => {
		const fleet = await openFleet();
		const journal = postgresJournal(fleet.pool("control"));
		const ports = fleet.ports();
		const plan = defineUpgradeRollout({
			...livePlan("live-erasures"),
			waves: [],
		});
		const rollOut = (replayErasures: UpgradeRolloutPorts["replayErasures"]) =>
			runUpgradeRollout({
				plan,
				ports: {
					...ports,
					replayErasures,
					async probeHealth(input) {
						if (input.release !== TARGET_RELEASE) {
							return ports.probeHealth(input);
						}
						await fleet.erase("canary", "c2");
						return { healthy: false };
					},
				},
				journal,
				migrationJournal: journal,
				clock: fleet.clock,
			});
		await expect(
			rollOut(() => {
				throw new Error("erasure ledger down");
			}),
		).rejects.toMatchObject({ code: "ERASURES_NOT_REPLAYED" });
		expect((await fleet.describe("canary")).rows).toHaveLength(2);

		const resumed = await rollOut(ports.replayErasures);
		expect(resumed.status).toBe("rolled-back");
		expect(await fleet.describe("canary")).toMatchObject({
			release: FROM_RELEASE,
			rows: [{ id: "c1", email: "ada@example.test" }],
		});
	}, 60_000);
});
