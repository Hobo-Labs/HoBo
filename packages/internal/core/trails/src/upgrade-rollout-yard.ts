import type { UpgradeRolloutFactRecord } from "./_generated/cue/trails/types.js";
import {
	type DataMigrationJournal,
	type DataMigrationPlan,
	type DataMigrationResult,
	type ExecuteDataMigrationOptions,
	executeDataMigration,
} from "./migration-executor.js";
import type {
	PortResult,
	SchemaApplyPort,
	SchemaSnapshotRef,
} from "./schema-apply-port.js";
import {
	stableDigest,
	type UpgradeDryRunRequest,
} from "./upgrade-preflight.js";
import type { RolloutLedger } from "./upgrade-rollout-ledger.js";
import type { UpgradeRolloutMigration } from "./upgrade-rollout-plan.js";
import { evaluateYardPreflight } from "./upgrade-rollout-preflight.js";
import {
	type MigrationSettlement,
	type PreflightResult,
	type RollbackSettlement,
	readyToSettle,
	type YardProgress,
} from "./upgrade-rollout-state.js";

export interface UpgradeRolloutClock {
	now(): string;
	sleep(milliseconds: number): Promise<void>;
}

export interface UpgradeRolloutMigrationTarget {
	readonly yardId: string;
	readonly migrationId: string;
	readonly tenant?: string;
}

export type UpgradeRolloutMigrationBinding = Pick<
	ExecuteDataMigrationOptions,
	"port" | "compatGate" | "policy"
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
	lease<T>(rolloutId: string, run: () => Promise<T>): Promise<T>;
	inspectYard(yardId: string): PortResult<UpgradeDryRunRequest>;
	bindMigration(
		target: UpgradeRolloutMigrationTarget,
	): PortResult<UpgradeRolloutMigrationBinding>;
	replayErasures(
		target: UpgradeRolloutMigrationTarget,
		snapshot: SchemaSnapshotRef,
	): PortResult<number>;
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
	readonly clock: UpgradeRolloutClock;
}

interface BoundMigration {
	readonly migrationId: string;
	readonly binding: UpgradeRolloutMigrationBinding;
	readonly target: UpgradeRolloutMigrationTarget;
	readonly plan: DataMigrationPlan;
}

const PROBE_ATTEMPTS = 5;
const PROBE_RETRY_MS = 5_000;
const CONTRACT_WAIT_MS = 15 * 60_000;
const CONTRACT_RETRY_MS = 30_000;

type SwapDirection = "upgrade" | "rollback";

const ROLLBACK_PROBE = "rollback-phase-in-effect";
const ROLLBACK_VERIFICATION = "rollback-requested";

class UpgradeRolloutRollback extends Error {
	constructor() {
		super("the rollout ordered this migration back to its snapshot");
		this.name = "UpgradeRolloutRollback";
	}
}

class SnapshotRefused extends Error {}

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

export class YardOperator {
	readonly #context: YardOperatorContext;

	constructor(context: YardOperatorContext) {
		this.#context = context;
	}

	async inspect(progress: YardProgress): Promise<void> {
		if (progress.started || progress.preflight?.status === "already-upgraded") {
			return;
		}
		const { ports, targetRelease } = this.#context;
		const { yardId } = progress.yard;
		let result: PreflightResult;
		try {
			result = evaluateYardPreflight(
				await ports.inspectYard(yardId),
				progress.yard,
				targetRelease,
			);
		} catch (error) {
			progress.inspectionFailure = `the Yard could not be inspected: ${error instanceof Error ? error.name : "non-Error thrown"}`;
			return;
		}
		progress.inspectionFailure = undefined;
		if (
			progress.preflight !== undefined &&
			stableDigest(progress.preflight) === stableDigest(result)
		) {
			return;
		}
		await this.#record({
			type: "upgrade-rollout.YardPreflighted",
			data: { yardId, result, at: this.#now() },
		});
	}

	async settle(progress: YardProgress): Promise<void> {
		if (!progress.started) {
			await this.inspect(progress);
			if (!readyToSettle(progress)) return;
			await this.#record({
				type: "upgrade-rollout.YardStarted",
				data: { yardId: progress.yard.yardId, at: this.#now() },
			});
		}
		if (progress.failure !== undefined) return this.rollBack(progress);
		const failure = await this.#upgrade(progress);
		if (failure !== undefined) await this.fail(progress, failure);
	}

	async fail(progress: YardProgress, reason: string): Promise<void> {
		await this.#record({
			type: "upgrade-rollout.YardFailed",
			data: { yardId: progress.yard.yardId, reason, at: this.#now() },
		});
		await this.rollBack(progress);
	}

	async healthy(progress: YardProgress, release: string): Promise<boolean> {
		const { ports, clock } = this.#context;
		const { yardId } = progress.yard;
		for (let attempt = 1; ; attempt += 1) {
			try {
				return (await ports.probeHealth({ yardId, release })).healthy;
			} catch (error) {
				if (attempt === PROBE_ATTEMPTS) throw error;
				await clock.sleep(PROBE_RETRY_MS);
			}
		}
	}

	async rollBack(progress: YardProgress): Promise<void> {
		if (progress.rolledBack || progress.operatorReason !== undefined) return;
		const blocker = await this.#restore(progress);
		const { yardId } = progress.yard;
		const at = this.#now();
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
			const settled = await this.#migrate(yardId, migration, CONTRACT_WAIT_MS);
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
			data: { yardId, at: this.#now() },
		});
		return undefined;
	}

	async #restore(progress: YardProgress): Promise<string | undefined> {
		const { yardId, migrations } = progress.yard;
		for (const [migrationId, settled] of progress.migrations) {
			if (settled.status === "held") {
				return describeSettlement(migrationId, settled);
			}
		}
		const newestFirst = migrations
			.flatMap((migration) => {
				const settled = progress.migrations.get(migration.plan.migrationId);
				return settled?.snapshot === undefined
					? []
					: [
							{
								migration,
								status: settled.status,
								snapshot: settled.snapshot,
							},
						];
			})
			.reverse();
		const firstChanged = newestFirst.findIndex(
			({ status }) => status !== "rolled-back",
		);
		const restores: (BoundMigration & { snapshot: SchemaSnapshotRef })[] = [];
		for (const { migration, snapshot } of firstChanged < 0
			? []
			: newestFirst.slice(firstChanged)) {
			restores.push({ ...(await this.#bind(yardId, migration)), snapshot });
		}
		if (progress.upgradeIntended && !progress.rollbackSwapped) {
			const failure = await this.#swap(progress, "rollback");
			if (failure !== undefined) return failure;
		}
		for (const { snapshot, ...bound } of restores) {
			const { migrationId } = bound;
			const restored =
				progress.rollbacks.get(migrationId) ??
				(await this.#rollBackMigration(yardId, bound, snapshot));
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
		const { ports, rolloutId, targetRelease, ledger } = this.#context;
		const { yardId } = progress.yard;
		const previous = this.#previousRelease(progress);
		await this.#record({
			type: "upgrade-rollout.ReleaseSwapIntended",
			data: { yardId, direction, at: this.#now() },
		});
		const [fromRelease, toRelease] =
			direction === "upgrade"
				? [previous, targetRelease]
				: [targetRelease, previous];
		await ledger.assertLeading();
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
			data: { yardId, direction, at: this.#now() },
		});
		return undefined;
	}

	async #migrate(
		yardId: string,
		migration: UpgradeRolloutMigration,
		contractWaitMs = 0,
	): Promise<MigrationSettlement> {
		const { clock } = this.#context;
		const bound = await this.#bind(yardId, migration);
		const { migrationId } = bound;
		await this.#record({
			type: "upgrade-rollout.MigrationIntended",
			data: { yardId, migrationId, at: this.#now() },
		});
		const deadline = Date.parse(this.#now()) + contractWaitMs;
		let settlement = await this.#advance(bound);
		while (
			settlement.status === "contract-blocked" &&
			Date.parse(this.#now()) < deadline
		) {
			await clock.sleep(CONTRACT_RETRY_MS);
			settlement = await this.#advance(bound);
		}
		await this.#record({
			type: "upgrade-rollout.MigrationSettled",
			data: { yardId, migrationId, ...settlement, at: this.#now() },
		});
		return settlement;
	}

	async #advance(bound: BoundMigration): Promise<MigrationSettlement> {
		try {
			const result = await this.#execute(bound, bound.plan, bound.binding);
			return {
				status: result.status,
				reasons: [...result.blockedReasons],
				...(result.snapshot === undefined
					? undefined
					: { snapshot: { ...result.snapshot } }),
			};
		} catch (error) {
			if (!(error instanceof SnapshotRefused)) throw error;
			return { status: "snapshot-refused", reasons: [error.message] };
		}
	}

	async #rollBackMigration(
		yardId: string,
		bound: BoundMigration,
		snapshot: SchemaSnapshotRef,
	): Promise<RollbackSettlement> {
		const { migrationId, binding, plan } = bound;
		await this.#record({
			type: "upgrade-rollout.MigrationRollbackIntended",
			data: { yardId, migrationId, at: this.#now() },
		});
		const { status, blockedReasons } = await this.#execute(
			bound,
			rollbackPlan(`${plan.migrationId}:rollback`),
			{
				port: rollbackPort(binding.port, snapshot),
				compatGate: binding.compatGate,
			},
		);
		if (status === "completed" || status === "contract-blocked") {
			throw new Error(`rollback of ${plan.migrationId} ended ${status}`);
		}
		const settlement = { status, reasons: [...blockedReasons] };
		await this.#record({
			type: "upgrade-rollout.MigrationRollbackSettled",
			data: { yardId, migrationId, ...settlement, at: this.#now() },
		});
		return settlement;
	}

	async #bind(
		yardId: string,
		{ tenant, plan }: UpgradeRolloutMigration,
	): Promise<BoundMigration> {
		const { ports, rolloutId } = this.#context;
		const { migrationId } = plan;
		const target = {
			yardId,
			migrationId,
			...(tenant === undefined ? undefined : { tenant }),
		};
		return {
			migrationId,
			target,
			binding: await ports.bindMigration(target),
			plan: {
				...plan,
				migrationId: `upgrade-rollout:${rolloutId}:${yardId}:${migrationId}`,
			},
		};
	}

	async #execute(
		{ target }: BoundMigration,
		plan: DataMigrationPlan,
		binding: UpgradeRolloutMigrationBinding,
	): Promise<DataMigrationResult> {
		const { ports, migrationJournal, ledger } = this.#context;
		try {
			return await executeDataMigration({
				...binding,
				plan,
				port: this.#fencedPort(binding.port),
				replayErasures: (snapshot) => ports.replayErasures(target, snapshot),
				journal: {
					load: (id) => migrationJournal.load(id),
					append: async (id, fact, expectedCount) => {
						await ledger.assertLeading();
						await migrationJournal.append(id, fact, expectedCount);
					},
				},
				clock: () => this.#now(),
			});
		} catch (error) {
			await ledger.assertLeading();
			throw error;
		}
	}

	#fencedPort(port: SchemaApplyPort): SchemaApplyPort {
		const { ledger } = this.#context;
		return {
			snapshot: async () => {
				await ledger.assertLeading();
				try {
					return await port.snapshot();
				} catch (error) {
					throw new SnapshotRefused(
						error instanceof Error ? error.name : "non-Error thrown",
					);
				}
			},
			applyPhase: async (phase, statements) => {
				await ledger.assertLeading();
				return port.applyPhase(phase, statements);
			},
			verify: (query) => port.verify(query),
			restore: async (snapshot) => {
				await ledger.assertLeading();
				return port.restore(snapshot);
			},
		};
	}

	#now(): string {
		return this.#context.clock.now();
	}

	#record(fact: UpgradeRolloutFactRecord): Promise<void> {
		return this.#context.ledger.record(fact);
	}
}
