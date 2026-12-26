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

const LEFT_OPEN = rolloutPlan({
	waves: [
		{
			yards: [yard("yard-a"), yard("yard-b")],
			maxParallelism: 1,
			failureBudget: 0,
		},
	],
	upgradedYardsOnHalt: "roll-back",
});

async function leftOpen(): Promise<RolloutFleet> {
	const fleet = new RolloutFleet();
	fleet.preflights.set(
		"yard-b",
		preflightRequest({ contractCompatibility: "needs-review" }),
	);
	expect((await run(fleet, LEFT_OPEN)).status).toBe("incomplete");
	return fleet;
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

	it("counts every unavailable Yard when one outage throws one shared error", async () => {
		const fleet = new RolloutFleet();
		const outage = new Error("connection pool is closed");
		const ports = fleet.ports();
		const yards: UpgradeRolloutPlanInput["waves"][number]["yards"] = [
			yard("yard-a"),
			yard("yard-b"),
			yard("yard-c"),
			yard("yard-d"),
			yard("yard-e"),
			yard("yard-f"),
		];
		await expect(
			run(
				fleet,
				rolloutPlan({
					waves: [{ yards, maxParallelism: 1, failureBudget: 1 }],
				}),
				{
					ports: intercepted(ports, {
						probeHealth: async (target) => {
							if (target.yardId !== "canary") throw outage;
							return ports.probeHealth(target);
						},
					}),
				},
			),
		).rejects.toSatisfy(
			(error) => error instanceof Error && error.cause === outage,
		);
		expect(fleet.swaps.map(({ yardId }) => yardId)).toEqual([
			"canary",
			"yard-a",
			"yard-b",
		]);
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

	it("stops waiting for old readers when a halt returns Yards", async () => {
		const fleet = new RolloutFleet();
		let checks = 0;
		fleet.sourceSchemaReaders = () => {
			checks += 1;
			if (checks === 3) fleet.haltReason = "stop";
			return ["old"];
		};
		const outcome = await run(
			fleet,
			rolloutPlan({ waves: [], upgradedYardsOnHalt: "roll-back" }),
		);
		expect(checks).toBe(3);
		expect(outcome).toMatchObject({
			status: "rolled-back",
			halt: { cause: "operator-request", reason: "stop" },
		});
		expect(outcome.yards[0]?.reasons[0]).toContain(
			"the rollout halted during the wait",
		);
	});

	it("finishes the waiting Yard and starts no other when a halt keeps Yards", async () => {
		const fleet = new RolloutFleet();
		let checks = 0;
		fleet.sourceSchemaReaders = () => {
			checks += 1;
			if (checks === 3) fleet.haltReason = "stop";
			return checks < 5 ? ["old"] : [];
		};
		const outcome = await run(fleet, rolloutPlan());
		expect(outcome).toMatchObject({
			status: "halted",
			halt: { cause: "operator-request", reason: "stop" },
		});
		expect(fleet.record("canary").history).toEqual(ORDERS);
		expect(fleet.swaps).toHaveLength(1);
	});

	it("decides one halt when several Yards see the request while waiting", async () => {
		const fleet = new RolloutFleet();
		fleet.sourceSchemaReaders = () => {
			if (fleet.swaps.length > 2) fleet.haltReason = "stop";
			return fleet.swaps.length > 0 ? ["old"] : [];
		};
		const outcome = await run(
			fleet,
			rolloutPlan({
				waves: [
					{
						yards: [yard("yard-a"), yard("yard-b")],
						maxParallelism: 2,
						failureBudget: 2,
					},
				],
			}),
			{
				ports: intercepted(fleet.ports(), {
					requestedHalt: async () => {
						await new Promise((resolve) => setImmediate(resolve));
						return fleet.haltReason === undefined
							? undefined
							: { reason: fleet.haltReason };
					},
				}),
			},
		);
		expect(outcome.halt?.cause).toBe("operator-request");
		expect(
			(await factTypes(fleet)).filter((type) => type.endsWith("HaltDecided")),
		).toHaveLength(1);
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
						if (!fleet.yards.has("yard-b")) {
							fleet.record("yard-b").release = "1.0.7";
						}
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

describe("upgrade rollout left open", () => {
	it("closes on a halt requested between runs, although no Yard is ready", async () => {
		const fleet = await leftOpen();
		fleet.haltReason = "incident 7";
		const outcome = await run(fleet, LEFT_OPEN);
		expect(outcome).toMatchObject({
			status: "halted",
			halt: { cause: "operator-request", reason: "incident 7" },
		});
		expect(await run(fleet, LEFT_OPEN)).toEqual(outcome);
	});

	it.each(["a halt", "a failure"])(
		"keeps Yards upgraded before it was left open on %s",
		async (cause) => {
			const fleet = await leftOpen();
			for (const yardId of ["canary", "yard-a"]) {
				const record = fleet.record(yardId);
				record.applied = [...record.applied, "later-writes"];
				fleet.unhealthy.add(`${yardId}@${TARGET_RELEASE}`);
			}
			if (cause === "a halt") fleet.haltReason = "close it";
			fleet.preflights.delete("yard-b");
			fleet.unhealthy.add(`yard-b@${TARGET_RELEASE}`);
			const outcome = await run(fleet, LEFT_OPEN);
			expect(outcome.status).toBe("halted");
			for (const yardId of ["canary", "yard-a"]) {
				expect(fleet.record(yardId)).toMatchObject({
					release: TARGET_RELEASE,
					applied: [...ORDERS, "later-writes"],
				});
			}
			expect(outcome.yards.slice(0, 2)).toEqual([
				expect.objectContaining({
					status: "upgraded",
					reasons: [expect.stringContaining("kept on the target release")],
				}),
				expect.objectContaining({
					status: "upgraded",
					reasons: [expect.stringContaining("kept on the target release")],
				}),
			]);
		},
	);

	it("soaks a late Yard without judging the Yards kept before it", async () => {
		const fleet = await leftOpen();
		fleet.unhealthy.add(`yard-a@${TARGET_RELEASE}`);
		fleet.preflights.delete("yard-b");
		const outcome = await run(fleet, LEFT_OPEN);
		expect(outcome.status).toBe("completed");
		expect(fleet.record("yard-a").history).toEqual(ORDERS);
	});

	it("still rolls back what a crashed run upgraded", async () => {
		const fleet = new RolloutFleet();
		const crashed = new ControllerProcess(40, true);
		await expect(
			run(fleet, LEFT_OPEN, {
				ports: crashed.ports(fleet.ports()),
				journal: crashed.rolloutJournal(fleet.journal),
				migrationJournal: crashed.journal(fleet.migrationJournal),
			}),
		).rejects.toBeInstanceOf(ProcessDied);
		expect(fleet.record("canary").release).toBe(TARGET_RELEASE);
		fleet.haltReason = "stop";
		const outcome = await run(fleet, LEFT_OPEN);
		expect(outcome.status).toBe("rolled-back");
		expect(fleet.record("canary")).toMatchObject({
			release: FROM_RELEASE,
			applied: [],
		});
	});

	it("does not roll back a Yard whose release was changed outside the rollout", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(
			fleet,
			rolloutPlan({ waves: [], upgradedYardsOnHalt: "roll-back" }),
			{
				clock: {
					now: fleet.clock.now,
					async sleep(milliseconds) {
						await fleet.clock.sleep(milliseconds);
						fleet.record("canary").release = "1.2.0";
						fleet.haltReason = "stop";
					},
				},
			},
		);
		expect(outcome.status).toBe("needs-operator");
		expect(outcome.yards[0]?.reasons).toEqual([
			"release 1.2.0 is installed where 1.1.0 was expected, so nothing more was rolled back",
		]);
		expect(fleet.record("canary")).toMatchObject({
			release: "1.2.0",
			applied: ORDERS,
		});
	});
});

describe("upgrade rollout erasures", () => {
	it("restores nothing more on a rerun once the release was put back by hand", async () => {
		const fleet = new RolloutFleet();
		const plan = rolloutPlan({ waves: [], upgradedYardsOnHalt: "roll-back" });
		const clock = {
			now: fleet.clock.now,
			async sleep(milliseconds: number) {
				await fleet.clock.sleep(milliseconds);
				fleet.haltReason = "stop";
			},
		};
		await expect(
			run(fleet, plan, {
				clock,
				ports: intercepted(fleet.ports(), {
					replayErasures: () => {
						throw new Error("erasure ledger down");
					},
				}),
			}),
		).rejects.toMatchObject({ code: "ERASURES_NOT_REPLAYED" });
		const record = fleet.record("canary");
		expect(record.release).toBe(FROM_RELEASE);
		record.release = TARGET_RELEASE;
		const restores = record.history.length;
		const outcome = await run(fleet, plan);
		expect(outcome.status).toBe("needs-operator");
		expect(record.history).toHaveLength(restores);
	});

	const canaryOnly = rolloutPlan({ waves: [] });

	it("retries an erasure replay that fails", async () => {
		const fleet = new RolloutFleet();
		fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
		const ports = fleet.ports();
		let attempts = 0;
		const outcome = await run(fleet, canaryOnly, {
			ports: intercepted(ports, {
				replayErasures: (target, snapshot) => {
					attempts += 1;
					if (attempts < 5) throw new Error("erasure ledger down");
					return ports.replayErasures(target, snapshot);
				},
			}),
		});
		expect(outcome.status).toBe("rolled-back");
		expect(fleet.erasureReplays).toEqual(["canary:orders#0"]);
	});

	it.each([
		["the rollback", undefined],
		["a failed phase", "canary/orders:backfill"],
	])(
		"rejects when erasures cannot be replayed after %s, and replays them on a rerun",
		async (_name, failingStatement) => {
			const fleet = new RolloutFleet();
			fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
			if (failingStatement !== undefined) {
				fleet.failingStatements.add(failingStatement);
			}
			await expect(
				run(fleet, canaryOnly, {
					ports: intercepted(fleet.ports(), {
						replayErasures: () => {
							throw new Error("erasure ledger down");
						},
					}),
				}),
			).rejects.toMatchObject({
				code: "ERASURES_NOT_REPLAYED",
				message: expect.stringContaining(
					"snapshot orders#0 was restored and erasures were not replayed",
				),
			});
			expect(await factTypes(fleet)).not.toContain("upgrade-rollout.Closed");
			const resumed = await run(fleet, canaryOnly);
			expect(resumed.status).toBe("rolled-back");
			expect(
				fleet
					.record("canary")
					.history.filter((step) => step.startsWith("restore")),
			).toHaveLength(2);
			expect(fleet.erasureReplays).toEqual(["canary:orders#0"]);
		},
	);

	it("says erased rows may be live when a restore does not report success", async () => {
		const fleet = new RolloutFleet();
		fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
		fleet.brokenRestores.add("canary");
		const outcome = await run(fleet, canaryOnly);
		expect(outcome.status).toBe("needs-operator");
		expect(outcome.yards[0]?.reasons.at(-1)).toContain(
			"the restore of snapshot orders#0 did not report success; if it took effect, rows erased since 2026-12-01T00:00:00.000Z are live again",
		);
	});
});

describe("upgrade rollout ports that fail", () => {
	const rollBack = rolloutPlan({ upgradedYardsOnHalt: "roll-back" });

	it("rolls the other Yards back when one cannot be reached, then rejects", async () => {
		const fleet = new RolloutFleet();
		fleet.unhealthy.add(`yard-c@${TARGET_RELEASE}`);
		const ports = fleet.ports();
		await expect(
			run(fleet, rollBack, {
				ports: intercepted(ports, {
					bindMigration: (target) => {
						if (target.yardId === "yard-b" && fleet.swaps.length > 3) {
							throw new Error("unreachable");
						}
						return ports.bindMigration(target);
					},
				}),
			}),
		).rejects.toThrow("unreachable");
		expect(
			[...fleet.yards].map(([yardId, { release }]) => [yardId, release]),
		).toEqual([
			["canary", FROM_RELEASE],
			["yard-a", FROM_RELEASE],
			["yard-b", TARGET_RELEASE],
			["yard-c", FROM_RELEASE],
		]);
		expect((await run(fleet, rollBack)).status).toBe("rolled-back");
		expect(fleet.record("yard-b").release).toBe(FROM_RELEASE);
	});

	it("settles the other started Yards, starts no more, and reports every error", async () => {
		const wave = (failureBudget: number) =>
			rolloutPlan({
				waves: [
					{
						yards: [
							yard("yard-a"),
							yard("yard-b"),
							yard("yard-c"),
							yard("yard-d"),
						],
						maxParallelism: 2,
						failureBudget,
					},
				],
			});
		const unreachable = (fleet: RolloutFleet) => {
			const ports = fleet.ports();
			return intercepted(ports, {
				bindMigration: (target) => {
					if (/yard-[ab]/.test(target.yardId)) {
						throw new Error(`${target.yardId} unreachable`);
					}
					return ports.bindMigration(target);
				},
			});
		};
		const strict = new RolloutFleet();
		await expect(
			run(strict, wave(0), { ports: unreachable(strict) }),
		).rejects.toThrow("yard-a unreachable; yard-b unreachable");
		expect(strict.yards.has("yard-c")).toBe(false);

		const tolerant = new RolloutFleet();
		await expect(
			run(tolerant, wave(2), { ports: unreachable(tolerant) }),
		).rejects.toThrow("yard-a unreachable; yard-b unreachable");
		expect(tolerant.record("yard-d").release).toBe(TARGET_RELEASE);
		expect((await run(tolerant, wave(2))).status).toBe("completed");
	});

	it("rolls the others back on a halt while a started Yard stays unreachable", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		const cut = intercepted(ports, {
			bindMigration: (target) => {
				if (target.yardId === "yard-b") throw new Error("unreachable");
				return ports.bindMigration(target);
			},
		});
		await expect(run(fleet, rollBack, { ports: cut })).rejects.toThrow();
		fleet.haltReason = "stop";
		await expect(run(fleet, rollBack, { ports: cut })).rejects.toThrow(
			"unreachable",
		);
		expect(await factTypes(fleet)).toContain("upgrade-rollout.HaltDecided");
		expect(fleet.record("canary").release).toBe(FROM_RELEASE);
		expect(fleet.record("yard-a").release).toBe(FROM_RELEASE);
	});

	it.each(["journal", "migrationJournal"] as const)(
		"touches no other Yard once the %s fails",
		async (broken) => {
			const fleet = new RolloutFleet();
			fleet.unhealthy.add(`yard-c@${TARGET_RELEASE}`);
			const failing = <Journal extends DataMigrationJournal>(
				durable: Journal,
			): Journal => ({
				...durable,
				async append(id, fact, expectedCount) {
					const { yardId } = fact.data;
					if (
						fact.type === "migration.RollbackDecided"
							? id.includes(":yard-b:")
							: fact.type === "upgrade-rollout.ReleaseSwapIntended" &&
								yardId === "yard-b" &&
								fact.data.direction === "rollback"
					) {
						throw new Error("disk full");
					}
					await durable.append(id, fact, expectedCount);
				},
			});
			await expect(
				run(fleet, rollBack, { [broken]: failing(fleet[broken]) }),
			).rejects.toThrow("disk full");
			const inspected = fleet.inspected.slice(-1);
			expect(inspected).toEqual(["yard-b"]);
			expect(fleet.record("canary").release).toBe(TARGET_RELEASE);
		},
	);

	it("retries a halt check that fails and rejects when it keeps failing", async () => {
		const fleet = new RolloutFleet();
		let asked = 0;
		const outcome = await run(fleet, rolloutPlan(), {
			ports: intercepted(fleet.ports(), {
				requestedHalt: () => {
					asked += 1;
					if (asked % 5 !== 0) throw new Error("blip");
					return undefined;
				},
			}),
		});
		expect(outcome.status).toBe("completed");
		await expect(
			run(new RolloutFleet(), rolloutPlan(), {
				ports: intercepted(new RolloutFleet().ports(), {
					requestedHalt: () => {
						throw new Error("blip");
					},
				}),
			}),
		).rejects.toThrow("blip");
	});

	it("names the code of a refused snapshot and where its message is", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		const outcome = await run(fleet, rolloutPlan({ waves: [] }), {
			ports: intercepted(ports, {
				bindMigration: async (target) => {
					const binding = await ports.bindMigration(target);
					return {
						...binding,
						port: {
							...binding.port,
							snapshot: () => {
								throw Object.assign(new Error("child references checkout"), {
									code: "2BP01",
								});
							},
						},
					};
				},
			}),
		});
		expect(outcome.yards[0]?.reasons).toEqual([
			"migration orders snapshot-refused: Error: 2BP01; its message is not journaled, look in the log of the schema port that bindMigration returned",
		]);
	});

	it("loads the rollout journal once in a clean run", async () => {
		const fleet = new RolloutFleet();
		let loads = 0;
		const outcome = await run(fleet, rolloutPlan(), {
			journal: {
				...fleet.journal,
				load: (id) => {
					loads += 1;
					return fleet.journal.load(id);
				},
			},
		});
		expect(outcome.status).toBe("completed");
		expect(loads).toBe(1);
	});
});

function unreachable(
	fleet: RolloutFleet,
	cut: (yardId: string) => boolean,
): UpgradeRolloutPorts {
	const ports = fleet.ports();
	const reach = (yardId: string) => {
		if (cut(yardId)) throw new Error(`${yardId} unreachable`);
	};
	return intercepted(ports, {
		bindMigration: (target) => {
			reach(target.yardId);
			return ports.bindMigration(target);
		},
		probeHealth: (input) => {
			reach(input.yardId);
			return ports.probeHealth(input);
		},
	});
}

describe("upgrade rollout with a started Yard it cannot settle", () => {
	const rollBack = rolloutPlan({ upgradedYardsOnHalt: "roll-back" });

	async function stuckOnYardB(): Promise<RolloutFleet> {
		const fleet = new RolloutFleet();
		await expect(
			run(fleet, rollBack, {
				ports: unreachable(fleet, (yardId) => yardId === "yard-b"),
			}),
		).rejects.toMatchObject({
			code: "YARDS_UNSETTLED",
			message: expect.stringMatching(/yard-b unreachable.*Yard yard-b/),
			yards: [
				{
					yardId: "yard-b",
					status: "in-progress",
					reasons: ["the Yard could not be settled: Error"],
				},
			],
		});
		return fleet;
	}

	it("names the Yard, records why once, and completes when the Yard returns", async () => {
		const fleet = await stuckOnYardB();
		await expect(
			run(fleet, rollBack, {
				ports: unreachable(fleet, (yardId) => yardId === "yard-b"),
			}),
		).rejects.toMatchObject({ code: "YARDS_UNSETTLED" });
		const facts = await fleet.journal.load("release-1.1.0");
		expect(
			facts.filter((fact) => fact.type === "upgrade-rollout.YardUnsettled"),
		).toEqual([
			expect.objectContaining({
				data: expect.objectContaining({
					yardId: "yard-b",
					reason: "the Yard could not be settled: Error",
				}),
			}),
		]);
		expect(fleet.yards.has("yard-c")).toBe(false);
		expect((await run(fleet, rollBack)).status).toBe("completed");
	});

	it.each(["no halt was", "a halt was already"])(
		"closes without touching a Yard the operator abandons when %s decided",
		async (before) => {
			const fleet = await stuckOnYardB();
			if (before !== "no halt was") {
				fleet.haltReason = "stop";
				await expect(
					run(fleet, rollBack, {
						ports: unreachable(fleet, (yardId) => yardId === "yard-b"),
					}),
				).rejects.toMatchObject({ code: "YARDS_UNSETTLED" });
			}
			const inspected = fleet.inspected.length;
			const touched: string[] = [];
			const abandoning = intercepted(
				unreachable(fleet, (yardId) => {
					touched.push(yardId);
					return yardId === "yard-b";
				}),
				{
					requestedHalt: () => ({
						reason: "host lost",
						abandonYards: ["yard-b", "yard-c"],
					}),
				},
			);
			const outcome = await run(fleet, rollBack, { ports: abandoning });
			expect(outcome.status).toBe("needs-operator");
			expect(statuses(outcome)).toEqual({
				canary: "rolled-back",
				"yard-a": "rolled-back",
				"yard-b": "needs-operator",
				"yard-c": "pending",
			});
			expect(outcome.yards[2]?.reasons).toEqual([
				"an operator abandoned the Yard: host lost; nothing more was changed on it; before that: the Yard could not be settled: Error",
			]);
			expect(touched).not.toContain("yard-b");
			expect(fleet.inspected.slice(inspected)).not.toContain("yard-b");
			expect(
				(await factTypes(fleet)).filter(
					(type) => type === "upgrade-rollout.HaltDecided",
				),
			).toHaveLength(1);
			expect(await run(fleet, rollBack)).toEqual(outcome);
		},
	);

	it("keeps saying that erased rows are live on a Yard the operator abandons", async () => {
		const fleet = new RolloutFleet();
		fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
		await expect(
			run(fleet, rollBack, {
				ports: intercepted(fleet.ports(), {
					replayErasures: () => {
						throw new Error("erasure ledger down");
					},
				}),
			}),
		).rejects.toMatchObject({
			code: "ERASURES_NOT_REPLAYED",
			yards: [{ yardId: "canary" }],
		});
		const outcome = await run(fleet, rollBack, {
			ports: intercepted(fleet.ports(), {
				requestedHalt: () => ({ reason: "gone", abandonYards: ["canary"] }),
			}),
		});
		expect(outcome.status).toBe("needs-operator");
		expect(outcome.yards[0]?.reasons.at(-1)).toContain("are live again");
	});

	it("settles a started Yard of a later wave although an earlier wave errors", async () => {
		const fleet = new RolloutFleet();
		fleet.preflights.set(
			"yard-b",
			preflightRequest({ contractCompatibility: "needs-review" }),
		);
		await expect(
			run(fleet, rollBack, {
				ports: unreachable(fleet, (yardId) => yardId === "yard-c"),
			}),
		).rejects.toMatchObject({ yards: [{ yardId: "yard-c" }] });
		fleet.preflights.delete("yard-b");
		await expect(
			run(fleet, rollBack, {
				ports: unreachable(fleet, (yardId) => /yard-[bc]/.test(yardId)),
			}),
		).rejects.toMatchObject({
			yards: [{ yardId: "yard-b" }, { yardId: "yard-c" }],
		});
		await expect(
			run(fleet, rollBack, {
				ports: unreachable(fleet, (yardId) => yardId === "yard-b"),
			}),
		).rejects.toMatchObject({ yards: [{ yardId: "yard-b" }] });
		expect(fleet.record("yard-c").release).toBe(TARGET_RELEASE);
		expect((await run(fleet, rollBack)).status).toBe("completed");
	});

	it("names a started Yard when the run ends before reaching it", async () => {
		const fleet = await stuckOnYardB();
		await expect(
			run(fleet, rollBack, {
				ports: intercepted(fleet.ports(), {
					requestedHalt: () => {
						throw new Error("halt store down");
					},
				}),
			}),
		).rejects.toMatchObject({
			message: expect.stringContaining("halt store down"),
			yards: [{ yardId: "yard-b" }],
		});
	});
});

describe("upgrade rollout with a release changed by hand", () => {
	const canaryOnly = rolloutPlan({
		waves: [],
		upgradedYardsOnHalt: "roll-back",
	});

	it.each([
		["upgrade-rollout.YardStarted", "1.2.0", FROM_RELEASE],
		["upgrade-rollout.YardStarted", TARGET_RELEASE, FROM_RELEASE],
		["upgrade-rollout.ReleaseSwapIntended", "1.2.0", "1.1.0 or 1.0.0"],
		["upgrade-rollout.ReleaseSwapped", FROM_RELEASE, TARGET_RELEASE],
		["upgrade-rollout.YardUpgraded", FROM_RELEASE, TARGET_RELEASE],
		["upgrade-rollout.StageSettled", "1.2.0", TARGET_RELEASE],
	])(
		"changes nothing more on resume after %s when %s is installed",
		async (lastFact, installed, expected) => {
			const fleet = new RolloutFleet();
			let dead = false;
			await expect(
				run(fleet, canaryOnly, {
					journal: {
						...fleet.journal,
						async append(id, fact, expectedCount) {
							if (dead) throw new ProcessDied();
							await fleet.journal.append(id, fact, expectedCount);
							dead = fact.type === lastFact;
						},
					},
				}),
			).rejects.toBeInstanceOf(ProcessDied);
			const record = fleet.record("canary");
			record.release = installed;
			const swaps = fleet.swaps.length;
			const history = [...record.history];
			const outcome = await run(fleet, canaryOnly);
			expect(outcome).toMatchObject({
				status: "needs-operator",
				halt: { cause: "yard-needs-operator" },
			});
			expect(outcome.yards[0]?.reasons).toEqual([
				`release ${installed} is installed where ${expected} was expected, so nothing more was ${/YardUpgraded|StageSettled/.test(lastFact) ? "rolled back" : "changed"}`,
			]);
			expect(record.release).toBe(installed);
			expect(fleet.swaps).toHaveLength(swaps);
			expect(record.history).toEqual(history);
		},
	);

	it("checks a started Yard again when its wave comes, after an earlier soak", async () => {
		const fleet = new RolloutFleet();
		fleet.preflights.set(
			"yard-b",
			preflightRequest({ contractCompatibility: "needs-review" }),
		);
		await expect(
			run(fleet, rolloutPlan(), {
				ports: unreachable(fleet, (yardId) => yardId === "yard-c"),
			}),
		).rejects.toMatchObject({ yards: [{ yardId: "yard-c" }] });
		fleet.preflights.delete("yard-b");
		const outcome = await run(fleet, rolloutPlan(), {
			clock: {
				now: fleet.clock.now,
				async sleep(milliseconds) {
					await fleet.clock.sleep(milliseconds);
					fleet.record("yard-c").release = "1.2.0";
				},
			},
		});
		expect(outcome.status).toBe("needs-operator");
		expect(fleet.record("yard-b").release).toBe(TARGET_RELEASE);
		expect(fleet.record("yard-c")).toMatchObject({
			release: "1.2.0",
			history: [],
		});
	});

	it("does not roll a failed Yard back over a release installed by hand", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(fleet, canaryOnly, {
			ports: intercepted(fleet.ports(), {
				probeHealth: () => {
					fleet.record("canary").release = "1.2.0";
					return { healthy: false };
				},
			}),
		});
		expect(outcome.status).toBe("needs-operator");
		expect(fleet.record("canary")).toMatchObject({
			release: "1.2.0",
			applied: ORDERS,
		});
	});

	it("reports an upgraded Yard it cannot inspect on resume and carries on", async () => {
		const fleet = new RolloutFleet();
		await expect(
			run(fleet, rolloutPlan(), {
				ports: unreachable(fleet, (yardId) => yardId === "yard-a"),
			}),
		).rejects.toMatchObject({ code: "YARDS_UNSETTLED" });
		const ports = fleet.ports();
		const outcome = await run(fleet, rolloutPlan(), {
			ports: intercepted(ports, {
				inspectYard: (yardId) => {
					if (yardId === "canary") throw new Error("dns");
					return ports.inspectYard(yardId);
				},
			}),
		});
		expect(outcome.status).toBe("completed");
		expect(outcome.yards[0]).toMatchObject({
			status: "upgraded",
			reasons: ["the Yard could not be inspected: Error"],
		});
	});
});

describe("upgrade rollout over Yards already on the target", () => {
	it("blocks one whose planned migrations did not finish", async () => {
		const fleet = new RolloutFleet();
		const record = fleet.record("yard-a");
		record.release = TARGET_RELEASE;
		record.applied = ["orders:expand", "orders:backfill"];
		const outcome = await run(fleet);
		expect(outcome.status).toBe("incomplete");
		expect(outcome.yards[1]).toMatchObject({
			status: "preflight-blocked",
			reasons: [
				"migration-incomplete: the contract phase of orders is not in effect",
			],
		});
		expect(record.history).toEqual([]);
		record.applied = ORDERS;
		const resumed = await run(fleet);
		expect(resumed.status).toBe("completed");
		expect(statuses(resumed)).toMatchObject({ "yard-a": "already-upgraded" });
	});

	it("blocks one whose migrations have no probe to show they finished", async () => {
		const fleet = new RolloutFleet();
		const canary = yard("canary");
		for (const { plan } of canary.migrations) {
			Reflect.deleteProperty(plan, "probes");
		}
		fleet.record("canary").release = TARGET_RELEASE;
		const outcome = await run(fleet, rolloutPlan({ canary }));
		expect(outcome.halt?.cause).toBe("canary-preflight");
		expect(outcome.yards[0]?.reasons).toEqual([
			"migration-unverified: orders has no contract probe to show it completed",
		]);
	});

	it.each([true, false])(
		"probes such a canary once before any wave (healthy: %s)",
		async (healthy) => {
			const fleet = new RolloutFleet();
			const record = fleet.record("canary");
			record.release = TARGET_RELEASE;
			record.applied = ORDERS;
			if (!healthy) fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
			const ports = fleet.ports();
			let probes = 0;
			const outcome = await run(
				fleet,
				rolloutPlan({ upgradedYardsOnHalt: "roll-back" }),
				{
					ports: intercepted(ports, {
						probeHealth: (input) => {
							if (input.yardId === "canary") probes += 1;
							return ports.probeHealth(input);
						},
					}),
				},
			);
			expect(probes).toBe(1);
			expect(outcome.status).toBe(healthy ? "completed" : "halted");
			expect(outcome.halt?.cause).toBe(healthy ? undefined : "canary-failed");
			expect(record).toMatchObject({ release: TARGET_RELEASE, history: [] });
			expect(fleet.swaps).toHaveLength(healthy ? 3 : 0);
		},
	);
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
				journal: process.rolloutJournal(fleet.journal),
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
			const takenOverAfterIntent = <Journal extends DataMigrationJournal>(
				durable: Journal,
			): Journal => ({
				...durable,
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
		expect(stream.map((fact) => fact.type)).toEqual([
			"migration.Planned",
			"migration.SnapshotTaken",
			"migration.PhaseIntended",
		]);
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
