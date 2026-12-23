import { randomUUID } from "node:crypto";
import type { UpgradeRolloutFactRecord } from "./_generated/cue/trails/types.js";
import type { DataMigrationJournal } from "./migration-executor.js";
import type { SchemaSnapshotRef } from "./schema-apply-port.js";
import {
	RolloutLedger,
	RolloutSuperseded,
	type UpgradeRolloutJournal,
} from "./upgrade-rollout-ledger.js";
import {
	type RolloutStage,
	rolloutStages,
	type UpgradeRolloutPlan,
} from "./upgrade-rollout-plan.js";
import {
	type ClosedStatus,
	type HaltDecision,
	type MigrationSettlement,
	type RolloutState,
	readyToSettle,
	type YardProgress,
} from "./upgrade-rollout-state.js";
import {
	askPort,
	type UpgradeRolloutClock,
	type UpgradeRolloutPorts,
	YardOperator,
} from "./upgrade-rollout-yard.js";

export type {
	UpgradeRolloutFact,
	UpgradeRolloutJournal,
} from "./upgrade-rollout-ledger.js";
export {
	defineUpgradeRollout,
	UpgradeRolloutError,
	type UpgradeRolloutErrorCode,
	type UpgradeRolloutMigration,
	type UpgradeRolloutPlan,
	type UpgradeRolloutPlanInput,
	type UpgradeRolloutWave,
	type UpgradeRolloutYard,
} from "./upgrade-rollout-plan.js";
export type {
	UpgradeRolloutClock,
	UpgradeRolloutHealth,
	UpgradeRolloutMigrationBinding,
	UpgradeRolloutMigrationTarget,
	UpgradeRolloutPorts,
	UpgradeRolloutReleaseSwap,
} from "./upgrade-rollout-yard.js";

export interface RunUpgradeRolloutOptions {
	readonly plan: UpgradeRolloutPlan;
	readonly ports: UpgradeRolloutPorts;
	readonly journal: UpgradeRolloutJournal;
	readonly migrationJournal: DataMigrationJournal;
	readonly clock?: UpgradeRolloutClock;
}

export type UpgradeRolloutStatus =
	| "completed"
	| "incomplete"
	| "halted"
	| "rolled-back"
	| "needs-operator"
	| "superseded";

export type UpgradeRolloutYardStatus =
	| "pending"
	| "preflight-blocked"
	| "already-upgraded"
	| "in-progress"
	| "upgraded"
	| "rolled-back"
	| "needs-operator";

export interface UpgradeRolloutYardOutcome {
	readonly yardId: string;
	readonly stage: number;
	readonly status: UpgradeRolloutYardStatus;
	readonly reasons: readonly string[];
	readonly migrations: readonly {
		readonly migrationId: string;
		readonly status: MigrationSettlement["status"];
		readonly snapshot?: SchemaSnapshotRef;
	}[];
}

export interface UpgradeRolloutOutcome {
	readonly rolloutId: string;
	readonly targetRelease: string;
	readonly planDigest: string;
	readonly status: UpgradeRolloutStatus;
	readonly halt?: {
		readonly cause: HaltDecision["cause"];
		readonly reason: string;
	};
	readonly yards: readonly UpgradeRolloutYardOutcome[];
}

const SOAK_POLL_MS = 15_000;

const SYSTEM_CLOCK: UpgradeRolloutClock = {
	now: () => new Date().toISOString(),
	sleep: (milliseconds) =>
		new Promise((resolve) => setTimeout(resolve, milliseconds)),
};

function yardStatus(progress: YardProgress): UpgradeRolloutYardStatus {
	if (progress.operatorReason !== undefined) return "needs-operator";
	if (progress.rolledBack) return "rolled-back";
	if (progress.failure !== undefined) return "in-progress";
	if (progress.upgraded) {
		return progress.rollbackSwapped || progress.rollbacks.size > 0
			? "in-progress"
			: "upgraded";
	}
	if (progress.started) return "in-progress";
	if (progress.inspectionFailure !== undefined) return "preflight-blocked";
	switch (progress.preflight?.status) {
		case "already-upgraded":
			return "already-upgraded";
		case "blocked":
			return "preflight-blocked";
		default:
			return "pending";
	}
}

function yardOutcome(
	progress: YardProgress,
	halted: boolean,
): UpgradeRolloutYardOutcome {
	const { preflight, inspectionFailure } = progress;
	const blockedReasons =
		preflight?.status === "blocked" ? preflight.reasons : [];
	const reasons = [
		...(inspectionFailure === undefined ? blockedReasons : [inspectionFailure]),
		...(progress.failure === undefined ? [] : [progress.failure]),
		...(progress.operatorReason === undefined ? [] : [progress.operatorReason]),
		...(progress.kept && halted
			? [
					"kept on the target release: an earlier run upgraded it and returned incomplete, so this halt did not roll it back",
				]
			: []),
	];
	return Object.freeze({
		yardId: progress.yard.yardId,
		stage: progress.stage,
		status: yardStatus(progress),
		reasons: Object.freeze([...new Set(reasons)]),
		migrations: Object.freeze(
			[...progress.migrations].map(([migrationId, settled]) =>
				Object.freeze({
					migrationId,
					status: progress.rollbacks.get(migrationId)?.status ?? settled.status,
					...(settled.snapshot === undefined
						? undefined
						: { snapshot: Object.freeze({ ...settled.snapshot }) }),
				}),
			),
		),
	});
}

function outcomeOf(
	plan: UpgradeRolloutPlan,
	state: RolloutState,
	status: UpgradeRolloutStatus,
): UpgradeRolloutOutcome {
	return Object.freeze({
		rolloutId: plan.definition.rolloutId,
		targetRelease: plan.definition.targetRelease,
		planDigest: plan.digest,
		status,
		...(state.halt === undefined
			? undefined
			: {
					halt: Object.freeze({
						cause: state.halt.cause,
						reason: state.halt.reason,
					}),
				}),
		yards: Object.freeze(
			state
				.yards()
				.map((progress) => yardOutcome(progress, state.halt !== undefined)),
		),
	});
}

function closingStatus(state: RolloutState): ClosedStatus {
	const statuses = state.yards().map(yardStatus);
	if (statuses.includes("needs-operator")) return "needs-operator";
	if (state.halt === undefined) {
		return statuses.every(
			(status) => status === "upgraded" || status === "already-upgraded",
		)
			? "completed"
			: "incomplete";
	}
	return statuses.includes("rolled-back") && !statuses.includes("upgraded")
		? "rolled-back"
		: "halted";
}

class RolloutController {
	readonly #plan: UpgradeRolloutPlan;
	readonly #ports: UpgradeRolloutPorts;
	readonly #ledger: RolloutLedger;
	readonly #clock: UpgradeRolloutClock;
	readonly #operator: YardOperator;
	readonly #failures = new Set<Error>();
	#halting: Promise<void> | undefined;

	constructor(
		options: RunUpgradeRolloutOptions,
		ledger: RolloutLedger,
		clock: UpgradeRolloutClock,
	) {
		this.#plan = options.plan;
		this.#ports = options.ports;
		this.#ledger = ledger;
		this.#clock = clock;
		this.#operator = new YardOperator({
			rolloutId: options.plan.definition.rolloutId,
			targetRelease: options.plan.definition.targetRelease,
			ports: options.ports,
			migrationJournal: options.migrationJournal,
			ledger,
			clock,
			haltRestores: async () =>
				(await this.#haltRequested()) &&
				this.#plan.definition.upgradedYardsOnHalt === "roll-back",
		});
	}

	async run(): Promise<ClosedStatus> {
		const status = await this.#advance().catch((error: Error) => {
			this.#failures.add(error);
			return undefined;
		});
		const failures = [...this.#failures];
		if (status !== undefined && failures.length === 0) return status;
		throw (
			failures.find((error) => error instanceof RolloutSuperseded) ??
			(failures.length === 1
				? failures[0]
				: new AggregateError(
						failures,
						failures.map((error) => error.message).join("; "),
					))
		);
	}

	async #advance(): Promise<ClosedStatus | undefined> {
		const state = this.#ledger.state;
		if (!state.planned) {
			await this.#record({
				type: "upgrade-rollout.Planned",
				data: {
					planDigest: this.#plan.digest,
					targetRelease: this.#plan.definition.targetRelease,
					at: this.#clock.now(),
				},
			});
		}
		await this.#record({
			type: "upgrade-rollout.ControllerClaimed",
			data: { controllerId: randomUUID(), at: this.#clock.now() },
		});
		if (!(await this.#haltRequested())) {
			for (const progress of state.yards()) {
				await this.#operator.inspect(progress);
			}
		}
		for (const stage of rolloutStages(this.#plan.definition)) {
			if (await this.#awaitsCanaryInspection()) break;
			await this.#runStage(stage);
			if (this.#failures.size > 0 && state.halt === undefined) return undefined;
		}
		await this.#awaitsCanaryInspection();
		if (
			state.halt !== undefined &&
			this.#plan.definition.upgradedYardsOnHalt === "roll-back"
		) {
			await this.#each(state.returnableNewestFirst(), (progress) =>
				this.#operator.rollBack(progress),
			);
		}
		if (this.#failures.size > 0) return undefined;
		const status = closingStatus(state);
		if (
			status === "incomplete" &&
			state
				.yards()
				.some((progress) => yardStatus(progress) === "preflight-blocked")
		) {
			await this.#record({
				type: "upgrade-rollout.Paused",
				data: { at: this.#clock.now() },
			});
			return status;
		}
		await this.#record({
			type: "upgrade-rollout.Closed",
			data: { status, at: this.#clock.now() },
		});
		return status;
	}

	async #awaitsCanaryInspection(): Promise<boolean> {
		const state = this.#ledger.state;
		const canary = state.yard(this.#plan.definition.canary.yardId);
		if (
			state.halt !== undefined ||
			yardStatus(canary) !== "preflight-blocked"
		) {
			return false;
		}
		if (canary.inspectionFailure !== undefined) return true;
		await this.#halt(
			"canary-preflight",
			`canary Yard ${canary.yard.yardId} did not pass preflight`,
		);
		return false;
	}

	async #runStage(stage: RolloutStage): Promise<void> {
		const state = this.#ledger.state;
		const yards = stage.yards.map((yard) => state.yard(yard.yardId));
		const unsettled = yards.filter(readyToSettle);
		if (state.stageSettled(stage.index) && unsettled.length === 0) return;
		await this.#settleYards(stage, unsettled);
		if ((await this.#mustHalt(stage)) || this.#failures.size > 0) return;
		await this.#soak(stage, yards);
		if ((await this.#breached(stage)) || this.#failures.size > 0) return;
		const { canary, targetRelease } = this.#plan.definition;
		const first = state.yard(canary.yardId);
		if (
			first.stage === stage.index &&
			yardStatus(first) === "already-upgraded" &&
			!(await this.#operator.healthy(first, targetRelease))
		) {
			await this.#halt(
				"canary-failed",
				`canary Yard ${canary.yardId} was already on release ${targetRelease} and is unhealthy`,
			);
			return;
		}
		await this.#record({
			type: "upgrade-rollout.StageSettled",
			data: { stage: stage.index, at: this.#clock.now() },
		});
	}

	async #settleYards(
		stage: RolloutStage,
		yards: readonly YardProgress[],
	): Promise<void> {
		const running = new Set<Promise<void>>();
		const unavailable = new Set<string>();
		const inFlightFirst = [
			...yards.filter((progress) => progress.started),
			...yards.filter((progress) => !progress.started),
		];
		try {
			for (const progress of inFlightFirst) {
				while (running.size >= stage.maxParallelism) {
					await Promise.race(running);
				}
				if (this.#failures.size > 0) await this.#ledger.assertLeading();
				if (
					!progress.started &&
					(unavailable.size + this.#failed(stage).length >
						stage.failureBudget ||
						(await this.#mustHalt(stage)))
				) {
					break;
				}
				const settled = this.#operator
					.settle(progress)
					.catch((error: Error) => {
						unavailable.add(progress.yard.yardId);
						throw error;
					});
				const task: Promise<void> = this.#attempt(settled).finally(() =>
					running.delete(task),
				);
				running.add(task);
			}
		} finally {
			await Promise.all(running);
		}
		if (this.#failures.size > 0) await this.#ledger.assertLeading();
	}

	async #each(
		yards: readonly YardProgress[],
		work: (progress: YardProgress) => Promise<void>,
	): Promise<void> {
		for (const progress of yards) {
			await this.#attempt(work(progress));
			if (this.#failures.size > 0) await this.#ledger.assertLeading();
		}
	}

	#attempt(work: Promise<void>): Promise<void> {
		return work.catch((error: Error) => {
			this.#failures.add(error);
		});
	}

	async #soak(
		stage: RolloutStage,
		yards: readonly YardProgress[],
	): Promise<void> {
		const state = this.#ledger.state;
		const upgraded = yards.filter(
			(progress) => yardStatus(progress) === "upgraded" && !progress.kept,
		);
		if (upgraded.length === 0) return;
		let until = state.soakUntil(stage.index);
		if (until === undefined) {
			const at = this.#clock.now();
			until = new Date(
				Date.parse(at) + this.#plan.definition.soakMs,
			).toISOString();
			await this.#record({
				type: "upgrade-rollout.SoakStarted",
				data: { stage: stage.index, until, at },
			});
		}
		const soaked = Date.parse(until);
		for (;;) {
			const remaining = soaked - Date.parse(this.#clock.now());
			if (remaining <= 0) break;
			await this.#clock.sleep(Math.min(remaining, SOAK_POLL_MS));
			if (await this.#mustHalt(stage)) return;
		}
		const { targetRelease } = this.#plan.definition;
		await this.#each(upgraded, async (progress) => {
			if (!(await this.#operator.healthy(progress, targetRelease))) {
				await this.#operator.fail(
					progress,
					`release ${targetRelease} is unhealthy after the soak`,
				);
			}
		});
	}

	async #mustHalt(stage: RolloutStage): Promise<boolean> {
		return (await this.#breached(stage)) || this.#haltRequested();
	}

	async #haltRequested(): Promise<boolean> {
		if (this.#ledger.state.halt !== undefined) return true;
		const request = await askPort(this.#clock, () =>
			this.#ports.requestedHalt(this.#plan.definition.rolloutId),
		);
		if (request === undefined) return false;
		await this.#halt("operator-request", request.reason || "no reason given");
		return true;
	}

	async #breached(stage: RolloutStage): Promise<boolean> {
		const state = this.#ledger.state;
		if (state.halt !== undefined) return true;
		const failed = this.#failed(stage);
		const stuck = failed.find(
			(progress) => progress.operatorReason !== undefined,
		);
		if (stuck !== undefined) {
			await this.#halt(
				"yard-needs-operator",
				`Yard ${stuck.yard.yardId} needs an operator`,
			);
			return true;
		}
		if (failed.length <= stage.failureBudget) return false;
		await this.#halt(
			stage.index === 0 ? "canary-failed" : "failure-budget",
			`${failed.length} failed in stage ${stage.index}, budget ${stage.failureBudget}: ${failed.map((progress) => progress.yard.yardId).join(", ")}`,
		);
		return true;
	}

	#failed(stage: RolloutStage): readonly YardProgress[] {
		return this.#ledger.state
			.yards()
			.filter(
				(progress) =>
					progress.stage === stage.index && progress.failure !== undefined,
			);
	}

	#halt(cause: HaltDecision["cause"], reason: string): Promise<void> {
		this.#halting ??= this.#record({
			type: "upgrade-rollout.HaltDecided",
			data: { cause, reason, at: this.#clock.now() },
		});
		return this.#halting;
	}

	#record(fact: UpgradeRolloutFactRecord): Promise<void> {
		return this.#ledger.record(fact);
	}
}

export async function runUpgradeRollout(
	options: RunUpgradeRolloutOptions,
): Promise<UpgradeRolloutOutcome> {
	return options.ports.lease(options.plan.definition.rolloutId, () =>
		lead(options),
	);
}

async function lead(
	options: RunUpgradeRolloutOptions,
): Promise<UpgradeRolloutOutcome> {
	const ledger = await RolloutLedger.open(options.journal, options.plan);
	const { state } = ledger;
	if (state.closed !== undefined) {
		return outcomeOf(options.plan, state, state.closed);
	}
	const controller = new RolloutController(
		options,
		ledger,
		options.clock ?? SYSTEM_CLOCK,
	);
	try {
		const status = await controller.run();
		return outcomeOf(options.plan, state, status);
	} catch (error) {
		if (!(error instanceof RolloutSuperseded)) throw error;
		return outcomeOf(options.plan, state, "superseded");
	}
}
