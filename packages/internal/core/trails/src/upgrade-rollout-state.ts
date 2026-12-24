import type {
	UpgradeRolloutFactRecord,
	UpgradeRolloutHaltDecided,
	UpgradeRolloutMigrationRollbackSettled,
	UpgradeRolloutMigrationSettled,
	UpgradeRolloutYardPreflighted,
} from "./_generated/cue/trails/types.js";
import {
	rolloutStages,
	rolloutYards,
	UpgradeRolloutError,
	type UpgradeRolloutPlan,
	type UpgradeRolloutYard,
} from "./upgrade-rollout-plan.js";

export type PreflightResult = UpgradeRolloutYardPreflighted["data"]["result"];
export type MigrationSettlement = Readonly<
	Omit<UpgradeRolloutMigrationSettled["data"], "at" | "yardId" | "migrationId">
>;
export type RollbackSettlement = Readonly<
	Omit<
		UpgradeRolloutMigrationRollbackSettled["data"],
		"at" | "yardId" | "migrationId"
	>
>;
export type HaltDecision = Readonly<
	Omit<UpgradeRolloutHaltDecided["data"], "at">
>;
export type ClosedStatus = Extract<
	UpgradeRolloutFactRecord,
	{ type: "upgrade-rollout.Closed" }
>["data"]["status"];

export interface YardProgress {
	readonly yard: UpgradeRolloutYard;
	readonly stage: number;
	preflight: PreflightResult | undefined;
	inspectionFailure: string | undefined;
	started: boolean;
	upgradeIntended: boolean;
	upgradeSwapped: boolean;
	rollbackIntended: boolean;
	rollbackSwapped: boolean;
	upgraded: boolean;
	kept: boolean;
	failure: string | undefined;
	unsettledReason: string | undefined;
	rolledBack: boolean;
	operatorReason: string | undefined;
	readonly migrations: Map<string, MigrationSettlement>;
	readonly rollbacks: Map<string, RollbackSettlement>;
}

export function mayStillChange(progress: YardProgress): boolean {
	return (
		progress.started &&
		!progress.kept &&
		!progress.rolledBack &&
		progress.operatorReason === undefined
	);
}

export function readyToSettle(progress: YardProgress): boolean {
	if (progress.rolledBack || progress.operatorReason !== undefined)
		return false;
	if (progress.started)
		return !progress.upgraded || progress.failure !== undefined;
	return (
		progress.inspectionFailure === undefined &&
		progress.preflight?.status === "passed"
	);
}

function invalidJournal(message: string): UpgradeRolloutError {
	return new UpgradeRolloutError("INVALID_JOURNAL", message);
}

export class RolloutState {
	readonly #plan: UpgradeRolloutPlan;
	readonly #yards = new Map<string, YardProgress>();
	readonly #soaks = new Map<number, string>();
	readonly #settledStages = new Set<number>();
	readonly #upgradeOrder: string[] = [];
	#planned = false;
	halt: HaltDecision | undefined;
	closed: ClosedStatus | undefined;

	constructor(plan: UpgradeRolloutPlan) {
		this.#plan = plan;
		for (const stage of rolloutStages(plan.definition)) {
			for (const yard of stage.yards) {
				this.#yards.set(yard.yardId, {
					yard,
					stage: stage.index,
					preflight: undefined,
					inspectionFailure: undefined,
					started: false,
					upgradeIntended: false,
					upgradeSwapped: false,
					rollbackIntended: false,
					rollbackSwapped: false,
					upgraded: false,
					kept: false,
					failure: undefined,
					unsettledReason: undefined,
					rolledBack: false,
					operatorReason: undefined,
					migrations: new Map(),
					rollbacks: new Map(),
				});
			}
		}
	}

	get planned(): boolean {
		return this.#planned;
	}

	yard(yardId: string): YardProgress {
		const progress = this.#yards.get(yardId);
		if (progress === undefined) {
			throw invalidJournal(`Yard ${yardId} is not part of this rollout`);
		}
		return progress;
	}

	yards(): readonly YardProgress[] {
		return rolloutYards(this.#plan.definition).map((yard) =>
			this.yard(yard.yardId),
		);
	}

	returnableNewestFirst(): readonly YardProgress[] {
		return this.#upgradeOrder
			.map((yardId) => this.yard(yardId))
			.filter((progress) => !progress.kept)
			.reverse();
	}

	soakUntil(stage: number): string | undefined {
		return this.#soaks.get(stage);
	}

	stageSettled(stage: number): boolean {
		return this.#settledStages.has(stage);
	}

	apply(fact: UpgradeRolloutFactRecord): void {
		if (this.closed !== undefined) {
			throw invalidJournal("the journal continues after the rollout closed");
		}
		if (fact.type === "upgrade-rollout.Planned") {
			if (this.#planned) throw invalidJournal("the rollout is planned twice");
			if (fact.data.planDigest !== this.#plan.digest) {
				throw new UpgradeRolloutError(
					"PLAN_MISMATCH",
					`rollout ${this.#plan.definition.rolloutId} was started with a different plan`,
				);
			}
			this.#planned = true;
			return;
		}
		if (!this.#planned) {
			throw invalidJournal("the journal does not start with the plan");
		}
		switch (fact.type) {
			case "upgrade-rollout.ControllerClaimed":
				return;
			case "upgrade-rollout.YardPreflighted":
				this.yard(fact.data.yardId).preflight = fact.data.result;
				return;
			case "upgrade-rollout.YardStarted": {
				const progress = this.yard(fact.data.yardId);
				if (progress.preflight?.status !== "passed") {
					throw invalidJournal(
						`Yard ${fact.data.yardId} started without a passed preflight`,
					);
				}
				progress.started = true;
				this.#settledStages.delete(progress.stage);
				this.#soaks.delete(progress.stage);
				return;
			}
			case "upgrade-rollout.MigrationIntended":
			case "upgrade-rollout.MigrationRollbackIntended":
				this.#startedMigration(fact.data.yardId, fact.data.migrationId);
				return;
			case "upgrade-rollout.MigrationSettled":
				this.#startedMigration(
					fact.data.yardId,
					fact.data.migrationId,
				).migrations.set(fact.data.migrationId, fact.data);
				return;
			case "upgrade-rollout.MigrationRollbackSettled":
				this.#startedMigration(
					fact.data.yardId,
					fact.data.migrationId,
				).rollbacks.set(fact.data.migrationId, fact.data);
				return;
			case "upgrade-rollout.ReleaseSwapIntended": {
				const progress = this.#startedYard(fact.data.yardId);
				if (fact.data.direction === "upgrade") progress.upgradeIntended = true;
				else progress.rollbackIntended = true;
				return;
			}
			case "upgrade-rollout.ReleaseSwapped": {
				const progress = this.#startedYard(fact.data.yardId);
				if (fact.data.direction === "upgrade") progress.upgradeSwapped = true;
				else progress.rollbackSwapped = true;
				return;
			}
			case "upgrade-rollout.YardUpgraded":
				this.#reachedYard(fact.data.yardId).upgraded = true;
				this.#upgradeOrder.push(fact.data.yardId);
				return;
			case "upgrade-rollout.YardFailed":
				this.#reachedYard(fact.data.yardId).failure = fact.data.reason;
				return;
			case "upgrade-rollout.YardUnsettled":
				this.#startedYard(fact.data.yardId).unsettledReason = fact.data.reason;
				return;
			case "upgrade-rollout.YardRolledBack":
				this.#reachedYard(fact.data.yardId).rolledBack = true;
				return;
			case "upgrade-rollout.YardNeedsOperator":
				this.#reachedYard(fact.data.yardId).operatorReason = fact.data.reason;
				return;
			case "upgrade-rollout.SoakStarted":
				this.#soaks.set(fact.data.stage, fact.data.until);
				return;
			case "upgrade-rollout.StageSettled":
				this.#settledStages.add(fact.data.stage);
				for (const progress of this.#yards.values()) {
					if (progress.stage === fact.data.stage) {
						progress.unsettledReason = undefined;
					}
				}
				return;
			case "upgrade-rollout.HaltDecided":
				this.halt = fact.data;
				return;
			case "upgrade-rollout.Paused":
				for (const progress of this.#yards.values()) {
					progress.kept = progress.upgraded && !progress.rolledBack;
				}
				return;
			case "upgrade-rollout.Closed":
				this.closed = fact.data.status;
				return;
		}
	}

	#startedYard(yardId: string): YardProgress {
		const progress = this.yard(yardId);
		if (!progress.started) {
			throw invalidJournal(`Yard ${yardId} changed before it was started`);
		}
		return progress;
	}

	#reachedYard(yardId: string): YardProgress {
		const progress = this.#startedYard(yardId);
		progress.unsettledReason = undefined;
		return progress;
	}

	#startedMigration(yardId: string, migrationId: string): YardProgress {
		const progress = this.#startedYard(yardId);
		if (
			!progress.yard.migrations.some(
				(migration) => migration.plan.migrationId === migrationId,
			)
		) {
			throw invalidJournal(
				`migration ${migrationId} is not planned for Yard ${yardId}`,
			);
		}
		return progress;
	}
}
