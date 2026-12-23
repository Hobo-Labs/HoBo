import { JournalConflictError } from "@hobo/data-core";
import { describe, expect, it } from "vitest";
import {
	type DataMigrationJournal,
	defineUpgradeRollout,
	type PortResult,
	type RunUpgradeRolloutOptions,
	runUpgradeRollout,
	type SchemaPhase,
	type SchemaPhaseResult,
	type UpgradeDryRunRequest,
	type UpgradeRolloutMigrationTarget,
	type UpgradeRolloutOutcome,
	type UpgradeRolloutPlanInput,
	type UpgradeRolloutPorts,
} from "../src/index.js";
import {
	ControllerProcess,
	FROM_RELEASE,
	LeaseHeld,
	ProcessDied,
	preflightRequest,
	RolloutFleet,
	rolloutPlan,
	TARGET_RELEASE,
	yard,
} from "./support/rollout-fleet.js";

const ORDERS = ["orders:expand", "orders:backfill", "orders:contract"];

function run(
	fleet: RolloutFleet,
	plan: UpgradeRolloutPlanInput = rolloutPlan(),
	overrides: Partial<RunUpgradeRolloutOptions> = {},
): Promise<UpgradeRolloutOutcome> {
	return runUpgradeRollout({
		plan: defineUpgradeRollout(plan),
		ports: fleet.ports(),
		journal: fleet.journal,
		migrationJournal: fleet.migrationJournal,
		clock: fleet.clock,
		...overrides,
	});
}

interface Interceptions extends Partial<UpgradeRolloutPorts> {
	applyPhase?(
		target: UpgradeRolloutMigrationTarget,
		phase: SchemaPhase,
		apply: () => PortResult<SchemaPhaseResult>,
	): PortResult<SchemaPhaseResult>;
}

function intercepted(
	ports: UpgradeRolloutPorts,
	{ applyPhase, ...overrides }: Interceptions,
): UpgradeRolloutPorts {
	const merged = { ...ports, ...overrides };
	if (applyPhase === undefined) return merged;
	return {
		...merged,
		bindMigration: async (target) => {
			const binding = await merged.bindMigration(target);
			return {
				...binding,
				port: {
					...binding.port,
					applyPhase: (phase, statements) =>
						applyPhase(target, phase, () =>
							binding.port.applyPhase(phase, statements),
						),
				},
			};
		},
	};
}

function withRollback(rollback: Partial<UpgradeDryRunRequest["rollback"]>) {
	const request = preflightRequest();
	return { ...request, rollback: { ...request.rollback, ...rollback } };
}

function statuses(outcome: UpgradeRolloutOutcome) {
	return Object.fromEntries(
		outcome.yards.map((entry) => [entry.yardId, entry.status]),
	);
}

async function factTypes(fleet: RolloutFleet): Promise<readonly string[]> {
	const facts = await fleet.journal.load("release-1.1.0");
	return facts.map((fact) => fact.type);
}

describe("upgrade rollout plan", () => {
	it.each([
		[
			"a parallelism of zero",
			{ waves: [{ yards: [yard("a")], maxParallelism: 0, failureBudget: 0 }] },
		],
		[
			"a rollout id that could collide with another journal",
			{ rolloutId: "a:b" },
		],
		[
			"a Yard in two stages",
			{
				waves: [
					{ yards: [yard("canary")], maxParallelism: 1, failureBudget: 0 },
				],
			},
		],
		[
			"a migration listed twice on one Yard",
			{ canary: yard("canary", "orders", "orders") },
		],
	] satisfies [string, Partial<UpgradeRolloutPlanInput>][])(
		"refuses %s",
		(_name, overrides) => {
			expect(() => defineUpgradeRollout(rolloutPlan(overrides))).toThrow(
				expect.objectContaining({ code: "INVALID_PLAN" }),
			);
		},
	);
});

describe("upgrade rollout", () => {
	it("upgrades the canary, soaks, then runs the waves in order", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(fleet);
		expect(outcome.status).toBe("completed");
		expect(new Set(Object.values(statuses(outcome)))).toEqual(
			new Set(["upgraded"]),
		);
		expect(fleet.swaps.map((swap) => swap.yardId)).toEqual([
			"canary",
			"yard-a",
			"yard-b",
			"yard-c",
		]);
		expect(fleet.clock.slept.reduce((total, slept) => total + slept)).toBe(
			180_000,
		);
		for (const record of fleet.yards.values()) {
			expect(record.history).toEqual(ORDERS);
			expect(record.release).toBe(TARGET_RELEASE);
		}
		const types = await factTypes(fleet);
		expect(types.every((type) => type.startsWith("upgrade-rollout."))).toBe(
			true,
		);
	});

	it("never runs more Yards of a wave at once than the plan allows", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		let running = 0;
		let peak = 0;
		const outcome = await run(
			fleet,
			rolloutPlan({
				waves: [
					{
						yards: ["a", "b", "c", "d", "e"].map((id) => yard(id)) as [
							ReturnType<typeof yard>,
							...ReturnType<typeof yard>[],
						],
						maxParallelism: 2,
						failureBudget: 0,
					},
				],
			}),
			{
				ports: {
					...ports,
					async swapRelease(swap) {
						running += 1;
						peak = Math.max(peak, running);
						await new Promise((resolve) => setImmediate(resolve));
						await ports.swapRelease(swap);
						running -= 1;
					},
				},
			},
		);
		expect(outcome.status).toBe("completed");
		expect(peak).toBe(2);
	});

	it("stops before anything changes when the canary fails preflight", async () => {
		const fleet = new RolloutFleet();
		fleet.preflights.set(
			"canary",
			preflightRequest({ backupPrerequisite: "required-but-missing" }),
		);
		const outcome = await run(fleet);
		expect(outcome).toMatchObject({
			status: "halted",
			halt: { cause: "canary-preflight" },
		});
		expect(statuses(outcome)).toEqual({
			canary: "preflight-blocked",
			"yard-a": "pending",
			"yard-b": "pending",
			"yard-c": "pending",
		});
		expect(fleet.swaps).toEqual([]);
		expect(await factTypes(fleet)).not.toContain("upgrade-rollout.YardStarted");
	});

	it("leaves a Yard untouched when its preflight does not cover the target release", async () => {
		const fleet = new RolloutFleet();
		fleet.preflights.set(
			"yard-a",
			preflightRequest({ targetVersion: "1.0.9" }),
		);
		const outcome = await run(fleet);
		expect(outcome.status).toBe("incomplete");
		expect(statuses(outcome)).toMatchObject({
			"yard-a": "preflight-blocked",
			"yard-b": "upgraded",
		});
		expect(fleet.yards.has("yard-a")).toBe(false);
	});

	it("finishes the contract phase only after the new release has replaced the old reader", async () => {
		const fleet = new RolloutFleet();
		const contractedOn: string[] = [];
		fleet.sourceSchemaReaders = (record) => {
			if (record.release === FROM_RELEASE) return [`app@${FROM_RELEASE}`];
			contractedOn.push(record.release);
			return [];
		};
		const outcome = await run(fleet, rolloutPlan({ waves: [] }));
		expect(outcome.status).toBe("completed");
		expect(contractedOn).toEqual([TARGET_RELEASE]);
		expect(fleet.record("canary").history).toEqual(ORDERS);
	});

	it("rolls a canary that turns unhealthy during the soak back to its snapshot", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(
			fleet,
			rolloutPlan({ canary: yard("canary", "orders", "users") }),
			{
				clock: {
					now: fleet.clock.now,
					async sleep(milliseconds) {
						await fleet.clock.sleep(milliseconds);
						fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
					},
				},
			},
		);
		expect(outcome).toMatchObject({
			status: "rolled-back",
			halt: { cause: "canary-failed" },
		});
		expect(statuses(outcome)).toMatchObject({
			canary: "rolled-back",
			"yard-a": "pending",
		});
		expect(fleet.record("canary")).toMatchObject({
			release: FROM_RELEASE,
			applied: [],
		});
		expect(fleet.erasureReplays).toEqual(["canary:users#1", "canary:orders#0"]);
	});

	it("continues within the failure budget and halts beyond it, undoing upgraded Yards newest first", async () => {
		const waves: UpgradeRolloutPlanInput["waves"] = [
			{
				yards: [yard("yard-a"), yard("yard-b"), yard("yard-c"), yard("yard-d")],
				maxParallelism: 1,
				failureBudget: 1,
			},
		];
		const tolerated = new RolloutFleet();
		tolerated.failingStatements.add("yard-a/orders:backfill");
		const continued = await run(tolerated, rolloutPlan({ waves }));
		expect(continued.status).toBe("incomplete");
		expect(statuses(continued)).toMatchObject({
			"yard-a": "rolled-back",
			"yard-d": "upgraded",
		});

		const exceeded = new RolloutFleet();
		exceeded.failingStatements.add("yard-a/orders:backfill");
		exceeded.unhealthy.add(`yard-c@${TARGET_RELEASE}`);
		const halted = await run(exceeded, rolloutPlan({ waves }));
		expect(halted).toMatchObject({
			status: "halted",
			halt: { cause: "failure-budget" },
		});
		expect(statuses(halted)).toEqual({
			canary: "upgraded",
			"yard-a": "rolled-back",
			"yard-b": "upgraded",
			"yard-c": "rolled-back",
			"yard-d": "pending",
		});

		const undone = new RolloutFleet();
		undone.failingStatements.add("yard-a/orders:backfill");
		undone.unhealthy.add(`yard-c@${TARGET_RELEASE}`);
		const rolledBack = await run(
			undone,
			rolloutPlan({ waves, upgradedYardsOnHalt: "roll-back" }),
		);
		expect(rolledBack.status).toBe("rolled-back");
		expect(
			undone.swaps
				.filter((swap) => swap.toRelease === FROM_RELEASE)
				.map((swap) => swap.yardId),
		).toEqual(["yard-c", "yard-b", "canary"]);
		for (const record of undone.yards.values()) {
			expect(record).toMatchObject({ release: FROM_RELEASE, applied: [] });
		}
	});

	it("honours an operator halt between Yards", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		const outcome = await run(fleet, rolloutPlan(), {
			ports: {
				...ports,
				async swapRelease(swap) {
					await ports.swapRelease(swap);
					if (swap.yardId === "yard-a") fleet.haltReason = "incident 42";
				},
			},
		});
		expect(outcome).toMatchObject({
			status: "halted",
			halt: { cause: "operator-request", reason: "incident 42" },
		});
		expect(statuses(outcome)).toEqual({
			canary: "upgraded",
			"yard-a": "upgraded",
			"yard-b": "pending",
			"yard-c": "pending",
		});
	});

	it("asks for an operator when a rollback fails", async () => {
		const fleet = new RolloutFleet();
		fleet.brokenRestores.add("canary");
		fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
		const outcome = await run(fleet);
		expect(outcome).toMatchObject({
			status: "needs-operator",
			halt: { cause: "yard-needs-operator" },
		});
		expect(outcome.yards[0]).toMatchObject({
			status: "needs-operator",
			migrations: [{ migrationId: "orders", status: "failed" }],
		});
		expect(await factTypes(fleet)).not.toContain(
			"upgrade-rollout.YardRolledBack",
		);
	});

	it("asks for an operator instead of restoring a migration the executor held", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		const outcome = await run(fleet, rolloutPlan(), {
			ports: {
				...ports,
				bindMigration: async (target) => ({
					...(await ports.bindMigration(target)),
					policy: () => ({ ok: false, findings: [{ code: "DENIED" }] }),
				}),
			},
		});
		expect(outcome.status).toBe("needs-operator");
		expect(fleet.record("canary").history).toEqual([]);
	});

	it("restores every older migration again once a newer one is restored", async () => {
		const fleet = new RolloutFleet();
		fleet.sourceSchemaReaders = (record) =>
			record.release === FROM_RELEASE ? ["old"] : [];
		fleet.failingStatements.add("canary/orders:contract");
		const outcome = await run(
			fleet,
			rolloutPlan({ canary: yard("canary", "orders", "users") }),
		);
		expect(outcome.yards[0]?.status).toBe("rolled-back");
		expect(fleet.record("canary").applied).toEqual([]);
		expect(fleet.erasureReplays).toEqual([
			"canary:orders#0",
			"canary:users#1",
			"canary:orders#0",
		]);
	});

	it("reports a wave Yard it could not inspect as incomplete and retries it", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		const outcome = await run(fleet, rolloutPlan(), {
			ports: intercepted(ports, {
				inspectYard: (yardId) => {
					if (yardId === "yard-a") throw new Error("api down");
					return ports.inspectYard(yardId);
				},
			}),
		});
		expect(outcome.status).toBe("incomplete");
		expect(statuses(outcome)).toMatchObject({
			"yard-a": "preflight-blocked",
			"yard-b": "upgraded",
			"yard-c": "upgraded",
		});
		const resumed = await run(fleet);
		expect(resumed.status).toBe("completed");
		expect(fleet.clock.slept.reduce((total, slept) => total + slept)).toBe(
			240_000,
		);
		expect(fleet.swaps.map((swap) => swap.yardId)).toEqual([
			"canary",
			"yard-b",
			"yard-c",
			"yard-a",
		]);
	});

	it("changes nothing while the canary cannot be inspected", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(fleet, rolloutPlan(), {
			ports: intercepted(fleet.ports(), {
				inspectYard: () => {
					throw new Error("api down");
				},
			}),
		});
		expect(outcome.status).toBe("incomplete");
		expect(fleet.yards.size).toBe(0);
		expect((await run(fleet)).status).toBe("completed");
	});

	it("closes as incomplete when a tolerated failure leaves a Yard behind", async () => {
		const fleet = new RolloutFleet();
		fleet.unhealthy.add(`yard-a@${TARGET_RELEASE}`);
		const waves: UpgradeRolloutPlanInput["waves"] = [
			{ yards: [yard("yard-a")], maxParallelism: 1, failureBudget: 1 },
		];
		const outcome = await run(fleet, rolloutPlan({ waves }));
		expect(outcome.status).toBe("incomplete");
		expect(outcome.halt).toBeUndefined();
		expect(await run(fleet, rolloutPlan({ waves }))).toEqual(outcome);
	});

	it("runs nothing on Yards that already have the target release", async () => {
		const fleet = new RolloutFleet();
		await run(fleet);
		const history = [...fleet.record("canary").history];
		for (const yardId of fleet.yards.keys()) {
			fleet.preflights.set(
				yardId,
				preflightRequest({ currentVersion: TARGET_RELEASE }),
			);
		}
		const outcome = await run(fleet, rolloutPlan({ rolloutId: "follow-up" }));
		expect(outcome.status).toBe("completed");
		expect(new Set(Object.values(statuses(outcome)))).toEqual(
			new Set(["already-upgraded"]),
		);
		expect(fleet.record("canary").history).toEqual(history);
		expect(fleet.swaps).toHaveLength(4);
	});

	it.each(["keep", "roll-back"] as const)(
		"honours a halt requested during the last soak with %s",
		async (upgradedYardsOnHalt) => {
			const fleet = new RolloutFleet();
			const outcome = await run(
				fleet,
				rolloutPlan({ waves: [], upgradedYardsOnHalt }),
				{
					clock: {
						now: fleet.clock.now,
						async sleep(milliseconds) {
							await fleet.clock.sleep(milliseconds);
							fleet.haltReason = "";
						},
					},
				},
			);
			expect(outcome).toMatchObject({
				status: upgradedYardsOnHalt === "keep" ? "halted" : "rolled-back",
				halt: { cause: "operator-request", reason: "no reason given" },
			});
			expect(fleet.clock.slept).toHaveLength(1);
		},
	);

	it("waits for old readers to drain before the contract phase", async () => {
		const fleet = new RolloutFleet();
		let checks = 0;
		fleet.sourceSchemaReaders = () => {
			checks += 1;
			if (checks === 2) throw new Error("gate offline");
			return checks < 5 ? ["old"] : [];
		};
		const outcome = await run(fleet, rolloutPlan({ waves: [] }));
		expect(outcome.status).toBe("completed");
		expect(fleet.record("canary").history).toEqual(ORDERS);
	});

	it("gives up on readers that never drain and returns the Yard", async () => {
		const fleet = new RolloutFleet();
		fleet.sourceSchemaReaders = () => ["old"];
		const outcome = await run(fleet, rolloutPlan({ waves: [] }));
		expect(outcome.status).toBe("rolled-back");
		expect(fleet.clock.slept.reduce((total, slept) => total + slept)).toBe(
			15 * 60_000,
		);
	});

	it.each([
		[
			"contract-compatibility-needs-review",
			preflightRequest({ contractCompatibility: "needs-review" }),
		],
		[
			"unsupported-path: pin below floor",
			{
				...preflightRequest(),
				unsupportedPath: { reason: "pin below floor", remediation: "bridge" },
			},
		],
		[
			"rollback-not-available: unavailable",
			withRollback({ state: "unavailable" }),
		],
		[
			"rollback-not-available: required-before-execution",
			withRollback({ state: "required-before-execution" }),
		],
		["rollback-release-missing", withRollback({ immutableSetRef: null })],
		["rollback-snapshot-missing", withRollback({ snapshotRef: null })],
		[
			"backup-not-verified: not-required",
			preflightRequest({ backupPrerequisite: "not-required" }),
		],
		[
			"deployment-mode-unsupported: sdk-package",
			preflightRequest({ deploymentMode: "sdk-package" }),
		],
	])("blocks a Yard at preflight with %s", async (reason, request) => {
		const fleet = new RolloutFleet();
		fleet.preflights.set("canary", request);
		const outcome = await run(fleet);
		expect(outcome.halt?.cause).toBe("canary-preflight");
		expect(outcome.yards[0]?.reasons).toEqual([reason]);
		expect(fleet.yards.size).toBe(0);
	});

	it("retries a health probe that does not answer", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		let probes = 0;
		const outcome = await run(fleet, rolloutPlan(), {
			ports: intercepted(ports, {
				probeHealth: (input) => {
					probes += 1;
					if (probes % 3 !== 0) throw new Error("dns");
					return ports.probeHealth(input);
				},
			}),
		});
		expect(outcome.status).toBe("completed");
	});

	it("leaves a Yard as it is when its health probe never answers", async () => {
		const fleet = new RolloutFleet();
		await expect(
			run(fleet, rolloutPlan(), {
				ports: intercepted(fleet.ports(), {
					probeHealth: () => {
						throw new Error("dns");
					},
				}),
			}),
		).rejects.toThrow("dns");
		expect(await factTypes(fleet)).not.toContain("upgrade-rollout.YardFailed");
		expect(fleet.record("canary").release).toBe(TARGET_RELEASE);
		expect((await run(fleet)).status).toBe("completed");
	});

	it("inspects each Yard again just before changing it", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(
			fleet,
			rolloutPlan({ upgradedYardsOnHalt: "roll-back" }),
			{
				clock: {
					now: fleet.clock.now,
					async sleep(milliseconds) {
						await fleet.clock.sleep(milliseconds);
						fleet.preflights.set(
							"yard-a",
							preflightRequest({ backupPrerequisite: "required-but-missing" }),
						);
						fleet.preflights.set(
							"yard-b",
							preflightRequest({ currentVersion: "1.0.7" }),
						);
						fleet.unhealthy.add(`yard-b@${TARGET_RELEASE}`);
					},
				},
			},
		);
		expect(statuses(outcome)).toMatchObject({
			"yard-a": "preflight-blocked",
			"yard-b": "rolled-back",
		});
		expect(fleet.yards.has("yard-a")).toBe(false);
		expect(fleet.swaps.find((swap) => swap.yardId === "yard-b")).toMatchObject({
			fromRelease: "1.0.7",
		});
		expect(fleet.record("yard-b").release).toBe("1.0.7");
	});

	it("blocks only the Yard whose inspection is malformed", async () => {
		const fleet = new RolloutFleet();
		const malformed = preflightRequest();
		Reflect.deleteProperty(malformed, "compatibility");
		fleet.preflights.set("yard-c", malformed);
		const outcome = await run(fleet);
		expect(outcome.status).toBe("incomplete");
		expect(statuses(outcome)).toEqual({
			canary: "upgraded",
			"yard-a": "upgraded",
			"yard-b": "upgraded",
			"yard-c": "preflight-blocked",
		});
	});

	it("returns the snapshots it leaves behind and records the restore in its own stream", async () => {
		const fleet = new RolloutFleet();
		fleet.unhealthy.add(`yard-a@${TARGET_RELEASE}`);
		const outcome = await run(fleet);
		expect(
			outcome.yards
				.slice(0, 2)
				.map((entry) => entry.migrations[0]?.snapshot?.ref),
		).toEqual(["orders#0", "orders#0"]);
		const stream = "upgrade-rollout:release-1.1.0:yard-a:orders";
		expect((await fleet.migrationJournal.load(stream)).at(-1)?.type).toBe(
			"migration.CutOver",
		);
		expect(
			(await fleet.migrationJournal.load(`${stream}:rollback`)).at(-1)?.type,
		).toBe("migration.RolledBack");
	});
});

describe("upgrade rollout durability", () => {
	const crashPlan = rolloutPlan({
		canary: yard("canary", "orders", "users"),
		waves: [
			{
				yards: [yard("yard-a"), yard("yard-b")],
				maxParallelism: 2,
				failureBudget: 0,
			},
		],
		upgradedYardsOnHalt: "roll-back",
	});

	async function attempt(
		fleet: RolloutFleet,
		process: ControllerProcess,
	): Promise<UpgradeRolloutOutcome | undefined> {
		try {
			return await run(fleet, crashPlan, {
				ports: process.ports(fleet.ports()),
				journal: process.journal(fleet.journal),
				migrationJournal: process.journal(fleet.migrationJournal),
			});
		} catch (error) {
			if (error instanceof ProcessDied) return undefined;
			throw error;
		}
	}

	it.each([
		["a clean rollout", false],
		["a rollout that fails in a wave", true],
	])(
		"resumes %s after a crash at every write",
		async (_name, fails) => {
			const fleetOf = () => {
				const fleet = new RolloutFleet();
				if (fails) fleet.unhealthy.add(`yard-b@${TARGET_RELEASE}`);
				return fleet;
			};
			const reference = fleetOf();
			const uninterrupted = new ControllerProcess(0, false);
			const expected = await attempt(reference, uninterrupted);
			expect(expected?.status).toBe(fails ? "rolled-back" : "completed");
			expect(uninterrupted.writes).toBeGreaterThan(60);

			for (let write = 1; write <= uninterrupted.writes; write += 1) {
				for (const landed of [false, true]) {
					const at = `write ${write}, ${landed ? "landed" : "lost"}`;
					const fleet = fleetOf();
					expect(
						await attempt(fleet, new ControllerProcess(write, landed)),
						at,
					).toBeUndefined();
					const resumed = await run(fleet, crashPlan);
					expect(resumed.status, at).toBe(expected?.status);
					expect(statuses(resumed), at).toEqual(
						statuses(expected as UpgradeRolloutOutcome),
					);
					for (const [yardId, record] of reference.yards) {
						const recovered = fleet.record(yardId);
						expect(recovered.release, at).toBe(record.release);
						expect(recovered.applied, at).toEqual(record.applied);
						expect(
							recovered.history.filter((step) => !step.startsWith("restore:")),
							at,
						).toEqual(
							record.history.filter((step) => !step.startsWith("restore:")),
						);
					}
				}
			}
		},
		60_000,
	);

	it("refuses a second controller while the first is inside a phase", async () => {
		const fleet = new RolloutFleet();
		let second: Promise<UpgradeRolloutOutcome> | undefined;
		const first = await run(fleet, rolloutPlan(), {
			ports: intercepted(fleet.ports(), {
				applyPhase: async (_target, _phase, apply) => {
					second ??= run(fleet);
					await expect(second).rejects.toBeInstanceOf(LeaseHeld);
					return apply();
				},
			}),
		});
		expect(first.status).toBe("completed");
		for (const record of fleet.yards.values()) {
			expect(record.history).toEqual(ORDERS);
		}
	});

	it("stops the old controller when its lease lapsed inside a phase", async () => {
		const fleet = new RolloutFleet();
		let successor: UpgradeRolloutOutcome | undefined;
		let factsAfterTakeover: readonly string[] = [];
		const first = await run(fleet, rolloutPlan(), {
			ports: intercepted(fleet.ports(), {
				lease: (_rolloutId, lead) => lead(),
				applyPhase: async (_target, _phase, apply) => {
					const result = await apply();
					if (successor === undefined) {
						successor = await run(fleet);
						factsAfterTakeover = await factTypes(fleet);
					}
					return result;
				},
			}),
		});
		expect(successor?.status).toBe("completed");
		expect(first.status).toBe("superseded");
		expect(await factTypes(fleet)).toEqual(factsAfterTakeover);
		for (const record of fleet.yards.values()) {
			expect(record.history).toEqual(ORDERS);
		}
	});

	it.each(["migration.PhaseIntended", "upgrade-rollout.ReleaseSwapIntended"])(
		"changes nothing when superseded right after writing %s",
		async (intent) => {
			const fleet = new RolloutFleet();
			let successor: UpgradeRolloutOutcome | undefined;
			const takenOverAfterIntent = (
				durable: DataMigrationJournal,
			): DataMigrationJournal => ({
				load: durable.load,
				async append(id, fact, expectedCount) {
					await durable.append(id, fact, expectedCount);
					if (fact.type === intent) successor ??= await run(fleet);
				},
			});
			const first = await run(fleet, rolloutPlan(), {
				ports: intercepted(fleet.ports(), {
					lease: (_rolloutId, lead) => lead(),
				}),
				journal: takenOverAfterIntent(fleet.journal),
				migrationJournal: takenOverAfterIntent(fleet.migrationJournal),
			});
			expect(successor?.status).toBe("completed");
			expect(first.status).toBe("superseded");
			expect(fleet.swaps).toHaveLength(4);
			for (const record of fleet.yards.values()) {
				expect(record.history).toEqual(ORDERS);
			}
		},
	);

	it("adds nothing to the migration journal once superseded", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(fleet, rolloutPlan(), {
			ports: intercepted(fleet.ports(), {
				applyPhase: async (_target, _phase, apply) => {
					const result = await apply();
					const facts = await fleet.journal.load("release-1.1.0");
					await fleet.journal.append(
						"release-1.1.0",
						{
							type: "upgrade-rollout.ControllerClaimed",
							data: { controllerId: "successor", at: fleet.clock.now() },
						},
						facts.length,
					);
					return result;
				},
			}),
		});
		expect(outcome.status).toBe("superseded");
		const stream = await fleet.migrationJournal.load(
			"upgrade-rollout:release-1.1.0:canary:orders",
		);
		expect(stream.at(-1)?.type).toBe("migration.PhaseIntended");
	});

	it("settles no Yard when a migration append conflicts, and resumes on the next run", async () => {
		const fleet = new RolloutFleet();
		await expect(
			run(fleet, rolloutPlan(), {
				migrationJournal: {
					load: fleet.migrationJournal.load,
					append(id, fact, expectedCount) {
						if (fact.type === "migration.PhaseApplied") {
							throw new JournalConflictError(id, expectedCount);
						}
						return fleet.migrationJournal.append(id, fact, expectedCount);
					},
				},
			}),
		).rejects.toBeInstanceOf(JournalConflictError);
		expect(await factTypes(fleet)).not.toContain("upgrade-rollout.YardFailed");
		const resumed = await run(fleet);
		expect(resumed.status).toBe("completed");
		expect(fleet.record("canary").history).toEqual(ORDERS);
	});

	it.each([
		["binding a migration for the upgrade", TARGET_RELEASE, "completed"],
		["binding a migration for the rollback", FROM_RELEASE, "rolled-back"],
	])("resumes after a failure %s", async (_name, release, status) => {
		const fleet = new RolloutFleet();
		const rollingBack = status === "rolled-back";
		if (rollingBack) fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
		const ports = fleet.ports();
		let binds = 0;
		await expect(
			run(fleet, rolloutPlan(), {
				ports: intercepted(ports, {
					bindMigration: (target) => {
						binds += 1;
						if (binds === (rollingBack ? 2 : 1)) throw new Error("dns");
						return ports.bindMigration(target);
					},
				}),
			}),
		).rejects.toThrow("dns");
		expect(fleet.swaps).toHaveLength(rollingBack ? 1 : 0);
		const resumed = await run(fleet);
		expect(resumed.status).toBe(status);
		expect(fleet.record("canary").release).toBe(release);
	});

	it("returns the recorded outcome of a closed rollout without touching a Yard", async () => {
		const fleet = new RolloutFleet();
		const first = await run(fleet);
		const facts = await factTypes(fleet);
		expect(await run(fleet)).toEqual(first);
		expect(await factTypes(fleet)).toEqual(facts);
	});

	it("refuses a different plan under the same rollout id", async () => {
		const fleet = new RolloutFleet();
		await run(fleet);
		await expect(run(fleet, rolloutPlan({ soakMs: 1 }))).rejects.toMatchObject({
			code: "PLAN_MISMATCH",
		});
	});

	it("refuses a journal holding a fact from the migration family", async () => {
		const fleet = new RolloutFleet();
		await fleet.journal.append(
			"release-1.1.0",
			{ type: "migration.Planned", data: { at: fleet.clock.now() } },
			0,
		);
		await expect(run(fleet)).rejects.toMatchObject({ code: "INVALID_JOURNAL" });
		expect(fleet.inspected).toEqual([]);
	});
});
