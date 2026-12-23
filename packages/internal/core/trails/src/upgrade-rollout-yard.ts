import type { UpgradeRolloutFactRecord } from "./_generated/cue/trails/types.js";
import { isJsonString } from "./json.js";
import {
	type DataMigrationJournal,
	type DataMigrationPlan,
	type ExecuteDataMigrationOptions,
	executeDataMigration,
	MIGRATION_EVENTS,
} from "./migration-executor.js";
import type {
	PortResult,
	SchemaApplyPort,
	SchemaSnapshotRef,
} from "./schema-apply-port.js";
import {
	evaluateUpgradeDryRun,
	type UpgradeDryRunRequest,
} from "./upgrade-preflight.js";
import type { RolloutLedger } from "./upgrade-rollout-ledger.js";
import type { UpgradeRolloutMigration } from "./upgrade-rollout-plan.js";
import type {
	MigrationSettlement,
	RollbackSettlement,
	YardProgress,
} from "./upgrade-rollout-state.js";

export interface UpgradeRolloutMigrationTarget {
	readonly yardId: string;
	readonly migrationId: string;
	readonly tenant?: string;
}

export type UpgradeRolloutMigrationBinding = Pick<
	ExecuteDataMigrationOptions,
	"port" | "compatGate" | "policy" | "replayErasures"
>;

export interface UpgradeRolloutReleaseSwap {
	readonly yardId: string;
	readonly fromRelease: string;
	readonly toRelease: string;
	readonly operationKey: string;
}

export interface UpgradeRolloutHealth {
	readonly healthy: boolean;
}

export interface UpgradeRolloutPorts {
	inspectYard(yardId: string): PortResult<UpgradeDryRunRequest>;
	bindMigration(
		target: UpgradeRolloutMigrationTarget,
	): PortResult<UpgradeRolloutMigrationBinding>;
	swapRelease(swap: UpgradeRolloutReleaseSwap): PortResult<void>;
	probeHealth(input: {
		readonly yardId: string;
		readonly release: string;
	}): PortResult<UpgradeRolloutHealth>;
	requestedHalt(
		rolloutId: string,
	): PortResult<{ readonly reason: string } | undefined>;
}

export interface YardOperatorContext {
	readonly rolloutId: string;
	readonly targetRelease: string;
	readonly ports: UpgradeRolloutPorts;
	readonly migrationJournal: DataMigrationJournal;
	readonly ledger: RolloutLedger;
	readonly now: () => string;
}

type SwapDirection = "upgrade" | "rollback";

const ROLLBACK_PROBE = "rollback-phase-in-effect";
const ROLLBACK_VERIFICATION = "rollback-requested";

class UpgradeRolloutRollback extends Error {
	constructor() {
		super("the rollout ordered this migration back to its snapshot");
		this.name = "UpgradeRolloutRollback";
	}
}

function rollbackPort(
	port: SchemaApplyPort,
	snapshot: SchemaSnapshotRef,
): SchemaApplyPort {
	return {
		snapshot: () => snapshot,
		applyPhase: (phase) => ({ phase, statements: 0, changes: 0 }),
		verify(query) {
			if (query === ROLLBACK_PROBE) return [];
			throw new UpgradeRolloutRollback();
		},
		restore: (ref) => port.restore(ref),
	};
}

function rollbackPlan(migrationId: string): DataMigrationPlan {
	return {
		migrationId,
		expand: [],
		backfill: [],
		contract: [],
		verify: { afterBackfill: ROLLBACK_VERIFICATION },
		probes: { expand: ROLLBACK_PROBE, backfill: ROLLBACK_PROBE },
	};
}

function describeSettlement(
	migrationId: string,
	settlement: MigrationSettlement | RollbackSettlement,
): string {
	const reasons = settlement.reasons.join("; ");
	return `migration ${migrationId} ${settlement.status}${reasons === "" ? "" : `: ${reasons}`}`;
}

function leftAtUncertainState(settlement: MigrationSettlement): boolean {
	return (
		settlement.status === "held" ||
		(settlement.status === "interrupted" && settlement.snapshot !== undefined)
	);
}

export class YardOperator {
	readonly #context: YardOperatorContext;

	constructor(context: YardOperatorContext) {
		this.#context = context;
	}

	async preflight(progress: YardProgress): Promise<void> {
		if (progress.preflight !== undefined) return;
		const { ports, targetRelease } = this.#context;
		const { yardId } = progress.yard;
		const settle = (
			result: NonNullable<YardProgress["preflight"]>,
		): Promise<void> =>
			this.#record({
				type: "upgrade-rollout.YardPreflighted",
				data: { yardId, result, at: this.#context.now() },
			});
		let request: UpgradeDryRunRequest;
		try {
			request = await ports.inspectYard(yardId);
		} catch (error) {
			return settle({
				status: "failed",
				reasons: [
					`the Yard could not be inspected: ${error instanceof Error ? error.name : "non-Error thrown"}`,
				],
			});
		}
		const report = evaluateUpgradeDryRun(request);
		const reasons = [
			...report.blockedReasons,
			...(report.migrationPlan.failure === undefined
				? []
				: [report.migrationPlan.failure.reason]),
			...(report.compatibility.targetVersion === targetRelease
				? []
				: [
						`preflight covers release ${report.compatibility.targetVersion}, not ${targetRelease}`,
					]),
		];
		const [first, ...others] = reasons;
		if (first === undefined) {
			return settle({
				status: "passed",
				fromRelease: report.compatibility.currentVersion,
				reportDigest: report.digest,
			});
		}
		return settle({
			status: report.status === "failed" ? "failed" : "blocked",
			reasons: [first, ...others],
			reportDigest: report.digest,
		});
	}

	async settle(progress: YardProgress): Promise<void> {
		if (progress.rolledBack || progress.operatorReason !== undefined) return;
		if (progress.failure !== undefined) return this.rollBack(progress);
		if (progress.upgraded) return;
		const failure = await this.#upgrade(progress);
		if (failure !== undefined) await this.fail(progress, failure);
	}

	async fail(progress: YardProgress, reason: string): Promise<void> {
		await this.#record({
			type: "upgrade-rollout.YardFailed",
			data: { yardId: progress.yard.yardId, reason, at: this.#context.now() },
		});
		await this.rollBack(progress);
	}

	async healthy(progress: YardProgress, release: string): Promise<boolean> {
		try {
			const health = await this.#context.ports.probeHealth({
				yardId: progress.yard.yardId,
				release,
			});
			return health.healthy;
		} catch {
			return false;
		}
	}

	async rollBack(progress: YardProgress): Promise<void> {
		if (progress.rolledBack || progress.operatorReason !== undefined) return;
		const blocker = await this.#restore(progress);
		const { yardId } = progress.yard;
		const at = this.#context.now();
		await this.#record(
			blocker === undefined
				? { type: "upgrade-rollout.YardRolledBack", data: { yardId, at } }
				: {
						type: "upgrade-rollout.YardNeedsOperator",
						data: { yardId, reason: blocker, at },
					},
		);
	}

	async #upgrade(progress: YardProgress): Promise<string | undefined> {
		const { targetRelease } = this.#context;
		const { yardId, migrations } = progress.yard;
		if (!progress.started) {
			await this.#record({
				type: "upgrade-rollout.YardStarted",
				data: { yardId, at: this.#context.now() },
			});
		}
		for (const migration of migrations) {
			const { migrationId } = migration.plan;
			const settled =
				progress.migrations.get(migrationId) ??
				(await this.#migrate(yardId, migration));
			if (
				settled.status !== "completed" &&
				settled.status !== "contract-blocked"
			) {
				return describeSettlement(migrationId, settled);
			}
		}
		if (!progress.upgradeSwapped) {
			const failure = await this.#swap(progress, "upgrade");
			if (failure !== undefined) return failure;
		}
		if (!(await this.healthy(progress, targetRelease))) {
			return `release ${targetRelease} is unhealthy after the swap`;
		}
		const awaitingContract = migrations.filter(
			(migration) =>
				progress.migrations.get(migration.plan.migrationId)?.status ===
				"contract-blocked",
		);
		for (const migration of awaitingContract) {
			const settled = await this.#migrate(yardId, migration);
			if (settled.status !== "completed") {
				return describeSettlement(migration.plan.migrationId, settled);
			}
		}
		if (
			awaitingContract.length > 0 &&
			!(await this.healthy(progress, targetRelease))
		) {
			return `release ${targetRelease} is unhealthy after the contract phase`;
		}
		await this.#record({
			type: "upgrade-rollout.YardUpgraded",
			data: { yardId, at: this.#context.now() },
		});
		return undefined;
	}

	async #restore(progress: YardProgress): Promise<string | undefined> {
		const { yardId, migrations } = progress.yard;
		for (const [migrationId, settled] of progress.migrations) {
			if (leftAtUncertainState(settled)) {
				return describeSettlement(migrationId, settled);
			}
		}
		if (progress.upgradeIntended && !progress.rollbackSwapped) {
			const failure = await this.#swap(progress, "rollback");
			if (failure !== undefined) return failure;
		}
		for (const migration of [...migrations].reverse()) {
			const { migrationId } = migration.plan;
			const settled = progress.migrations.get(migrationId);
			if (settled?.snapshot === undefined || settled.status === "rolled-back") {
				continue;
			}
			const restored =
				progress.rollbacks.get(migrationId) ??
				(await this.#rollBackMigration(yardId, migration, settled.snapshot));
			if (restored.status !== "rolled-back") {
				return `rollback of ${describeSettlement(migrationId, restored)}`;
			}
		}
		const release = this.#previousRelease(progress);
		return (await this.healthy(progress, release))
			? undefined
			: `release ${release} is unhealthy after the rollback`;
	}

	#previousRelease(progress: YardProgress): string {
		if (progress.preflight?.status !== "passed") {
			throw new Error(
				`Yard ${progress.yard.yardId} has no passed preflight to return to`,
			);
		}
		return progress.preflight.fromRelease;
	}

	async #swap(
		progress: YardProgress,
		direction: SwapDirection,
	): Promise<string | undefined> {
		const { ports, rolloutId, targetRelease } = this.#context;
		const { yardId } = progress.yard;
		const previous = this.#previousRelease(progress);
		await this.#record({
			type: "upgrade-rollout.ReleaseSwapIntended",
			data: { yardId, direction, at: this.#context.now() },
		});
		const [fromRelease, toRelease] =
			direction === "upgrade"
				? [previous, targetRelease]
				: [targetRelease, previous];
		try {
			await ports.swapRelease({
				yardId,
				fromRelease,
				toRelease,
				operationKey: `${rolloutId}:${yardId}:${direction}`,
			});
		} catch (error) {
			return `swap to release ${toRelease} failed: ${error instanceof Error ? error.name : "non-Error thrown"}`;
		}
		await this.#record({
			type: "upgrade-rollout.ReleaseSwapped",
			data: { yardId, direction, at: this.#context.now() },
		});
		return undefined;
	}

	async #migrate(
		yardId: string,
		migration: UpgradeRolloutMigration,
	): Promise<MigrationSettlement> {
		const { migrationId } = migration.plan;
		await this.#record({
			type: "upgrade-rollout.MigrationIntended",
			data: { yardId, migrationId, at: this.#context.now() },
		});
		const journalId = this.#journalId(yardId, migrationId);
		const settlement = await this.#execute(
			yardId,
			migration,
			journalId,
			(binding) => ({
				...binding,
				plan: { ...migration.plan, migrationId: journalId },
			}),
		);
		await this.#record({
			type: "upgrade-rollout.MigrationSettled",
			data: { yardId, migrationId, ...settlement, at: this.#context.now() },
		});
		return settlement;
	}

	async #rollBackMigration(
		yardId: string,
		migration: UpgradeRolloutMigration,
		snapshot: SchemaSnapshotRef,
	): Promise<RollbackSettlement> {
		const { migrationId } = migration.plan;
		await this.#record({
			type: "upgrade-rollout.MigrationRollbackIntended",
			data: { yardId, migrationId, at: this.#context.now() },
		});
		const journalId = `${this.#journalId(yardId, migrationId)}:rollback`;
		const { status, reasons } = await this.#execute(
			yardId,
			migration,
			journalId,
			({ port, compatGate, replayErasures }) => ({
				port: rollbackPort(port, snapshot),
				compatGate,
				...(replayErasures === undefined ? undefined : { replayErasures }),
				plan: rollbackPlan(journalId),
			}),
		);
		if (status === "completed" || status === "contract-blocked") {
			throw new Error(`rollback ${journalId} ended ${status}`);
		}
		await this.#record({
			type: "upgrade-rollout.MigrationRollbackSettled",
			data: { yardId, migrationId, status, reasons, at: this.#context.now() },
		});
		return { status, reasons };
	}

	async #execute(
		yardId: string,
		migration: UpgradeRolloutMigration,
		journalId: string,
		prepare: (
			binding: UpgradeRolloutMigrationBinding,
		) => Omit<ExecuteDataMigrationOptions, "journal" | "clock">,
	): Promise<MigrationSettlement> {
		const { ports, migrationJournal, ledger, now } = this.#context;
		try {
			const binding = await ports.bindMigration({
				yardId,
				migrationId: migration.plan.migrationId,
				...(migration.tenant === undefined
					? undefined
					: { tenant: migration.tenant }),
			});
			const result = await executeDataMigration({
				...prepare(binding),
				journal: migrationJournal,
				clock: now,
			});
			return {
				status: result.status,
				reasons: [...result.blockedReasons],
				...(result.snapshot === undefined
					? undefined
					: { snapshot: { ...result.snapshot } }),
			};
		} catch (error) {
			await ledger.assertLeading();
			const snapshot = await this.#recordedSnapshot(journalId);
			return {
				status: "interrupted",
				reasons: [error instanceof Error ? error.name : "non-Error thrown"],
				...(snapshot === undefined ? undefined : { snapshot }),
			};
		}
	}

	async #recordedSnapshot(
		journalId: string,
	): Promise<{ ref: string; takenAt: string } | undefined> {
		const facts = await this.#context.migrationJournal.load(journalId);
		const taken = facts.find(
			(fact) => fact.type === MIGRATION_EVENTS.SnapshotTaken,
		);
		const ref = taken?.data.snapshotRef;
		const takenAt = taken?.data.takenAt;
		return isJsonString(ref) && isJsonString(takenAt)
			? { ref, takenAt }
			: undefined;
	}

	#journalId(yardId: string, migrationId: string): string {
		return `upgrade-rollout:${this.#context.rolloutId}:${yardId}:${migrationId}`;
	}

	#record(fact: UpgradeRolloutFactRecord): Promise<void> {
		return this.#context.ledger.record(fact);
	}
}
