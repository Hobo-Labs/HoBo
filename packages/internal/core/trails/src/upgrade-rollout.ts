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
	readonly controllerId?: string;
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

function yardOutcome(progress: YardProgress): UpgradeRolloutYardOutcome {
	const { preflight, inspectionFailure } = progress;
	const blockedReasons =
		preflight?.status === "blocked" ? preflight.reasons : [];
	const reasons = [
		...(inspectionFailure === undefined ? blockedReasons : [inspectionFailure]),
		...(progress.failure === undefined ? [] : [progress.failure]),
		...(progress.operatorReason === undefined ? [] : [progress.operatorReason]),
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
		yards: Object.freeze(state.yards().map(yardOutcome)),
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
		});
	}

	async run(controllerId: string): Promise<ClosedStatus> {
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
			data: { controllerId, at: this.#clock.now() },
		});
		if (state.halt === undefined) {
			for (const progress of state.yards()) {
				await this.#operator.inspect(progress);
			}
		}
		for (const stage of rolloutStages(this.#plan.definition)) {
			if (await this.#awaitsCanaryInspection()) return "incomplete";
			await this.#runStage(stage);
		}
		if (await this.#awaitsCanaryInspection()) return "incomplete";
		if (
			state.halt !== undefined &&
			this.#plan.definition.upgradedYardsOnHalt === "roll-back"
		) {
			for (const progress of state.upgradedNewestFirst()) {
				await this.#operator.rollBack(progress);
			}
		}
		const status = closingStatus(state);
		if (
			status === "incomplete" &&
			state
				.yards()
				.some((progress) => yardStatus(progress) === "preflight-blocked")
		) {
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
		if (await this.#mustHalt(stage)) return;
		await this.#soak(stage, yards);
		if (await this.#breached(stage)) return;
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
		const failures: Error[] = [];
		const inFlightFirst = [
			...yards.filter((progress) => progress.started),
			...yards.filter((progress) => !progress.started),
		];
		try {
			for (const progress of inFlightFirst) {
				while (running.size >= stage.maxParallelism) {
					await Promise.race(running);
				}
				if (failures.length > 0) break;
				if (!progress.started && (await this.#mustHalt(stage))) break;
				const task: Promise<void> = this.#operator
					.settle(progress)
					.catch((error) => {
						failures.push(error);
					})
					.finally(() => running.delete(task));
				running.add(task);
			}
		} finally {
			await Promise.all(running);
		}
		const failure =
			failures.find((error) => error instanceof RolloutSuperseded) ??
			failures[0];
		if (failure !== undefined) throw failure;
	}

	async #soak(
		stage: RolloutStage,
		yards: readonly YardProgress[],
	): Promise<void> {
		const state = this.#ledger.state;
		const upgraded = yards.filter(
			(progress) => yardStatus(progress) === "upgraded",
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
		for (const progress of upgraded) {
			if (!(await this.#operator.healthy(progress, targetRelease))) {
				await this.#operator.fail(
					progress,
					`release ${targetRelease} is unhealthy after the soak`,
				);
			}
		}
	}

	async #mustHalt(stage: RolloutStage): Promise<boolean> {
		if (await this.#breached(stage)) return true;
		const request = await this.#ports.requestedHalt(
			this.#plan.definition.rolloutId,
		);
		if (request === undefined) return false;
		await this.#halt("operator-request", request.reason || "no reason given");
		return true;
	}

	async #breached(stage: RolloutStage): Promise<boolean> {
		const state = this.#ledger.state;
		if (state.halt !== undefined) return true;
		const failed = state
			.yards()
			.filter(
				(progress) =>
					progress.stage === stage.index && progress.failure !== undefined,
			);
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

	#halt(cause: HaltDecision["cause"], reason: string): Promise<void> {
		return this.#record({
			type: "upgrade-rollout.HaltDecided",
			data: { cause, reason, at: this.#clock.now() },
		});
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
		const status = await controller.run(options.controllerId ?? randomUUID());
		return outcomeOf(options.plan, state, status);
	} catch (error) {
		if (!(error instanceof RolloutSuperseded)) throw error;
		return outcomeOf(options.plan, state, "superseded");
	}
}
