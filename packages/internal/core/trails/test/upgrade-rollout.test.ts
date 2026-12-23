import { describe, expect, it } from "vitest";
import {
	defineUpgradeRollout,
	type RunUpgradeRolloutOptions,
	runUpgradeRollout,
	type UpgradeRolloutOutcome,
	type UpgradeRolloutPlanInput,
} from "../src/index.js";
import {
	ControllerProcess,
	FROM_RELEASE,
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
		expect(fleet.clock.slept).toEqual([60_000, 60_000, 60_000]);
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
		expect(outcome.status).toBe("completed");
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
		expect(continued.status).toBe("completed");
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

	it.each([
		[
			"held for want of an erasure replay",
			(fleet: RolloutFleet) => {
				fleet.replayErasures = false;
			},
			"held",
		],
		[
			"failed",
			(fleet: RolloutFleet) => {
				fleet.brokenRestores.add("canary");
			},
			"failed",
		],
	])(
		"asks for an operator when a rollback is %s",
		async (_name, breakRollback, status) => {
			const fleet = new RolloutFleet();
			breakRollback(fleet);
			fleet.unhealthy.add(`canary@${TARGET_RELEASE}`);
			const outcome = await run(fleet);
			expect(outcome).toMatchObject({
				status: "needs-operator",
				halt: { cause: "yard-needs-operator" },
			});
			expect(outcome.yards[0]).toMatchObject({
				status: "needs-operator",
				migrations: [{ migrationId: "orders", status }],
			});
			expect(await factTypes(fleet)).not.toContain(
				"upgrade-rollout.YardRolledBack",
			);
		},
	);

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

	it("asks for an operator when a migration stops partway with its snapshot taken", async () => {
		const fleet = new RolloutFleet();
		const outcome = await run(fleet, rolloutPlan(), {
			migrationJournal: {
				load: fleet.migrationJournal.load,
				append(id, fact, expectedCount) {
					if (fact.type === "migration.PhaseApplied") {
						throw new Error("journal unavailable");
					}
					return fleet.migrationJournal.append(id, fact, expectedCount);
				},
			},
		});
		expect(outcome.status).toBe("needs-operator");
		expect(outcome.yards[0]).toMatchObject({
			status: "needs-operator",
			migrations: [{ migrationId: "orders", status: "interrupted" }],
		});
		expect(fleet.record("canary").history).toEqual(["orders:expand"]);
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

	it("lets only one of two controllers advance", async () => {
		const fleet = new RolloutFleet();
		const outcomes = await Promise.all([run(fleet), run(fleet)]);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
			"completed",
			"superseded",
		]);
		expect(fleet.swaps).toHaveLength(4);
		for (const record of fleet.yards.values()) {
			expect(record.history).toEqual(ORDERS);
		}
	});

	it("stops a stalled controller once another has taken over", async () => {
		const fleet = new RolloutFleet();
		const ports = fleet.ports();
		let release = () => {};
		const stalled = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached = () => {};
		const swapping = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const first = run(fleet, rolloutPlan(), {
			ports: {
				...ports,
				async swapRelease() {
					reached();
					await stalled;
				},
			},
		});
		await swapping;
		expect((await run(fleet)).status).toBe("completed");
		const settled = await factTypes(fleet);
		release();
		expect((await first).status).toBe("superseded");
		expect(await factTypes(fleet)).toEqual(settled);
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
