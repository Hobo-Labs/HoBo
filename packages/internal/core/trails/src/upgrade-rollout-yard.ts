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
import {
	UpgradeRolloutError,
	type UpgradeRolloutMigration,
	type UpgradeRolloutYard,
} from "./upgrade-rollout-plan.js";
import {
	evaluateYardPreflight,
	installedRelease,
} from "./upgrade-rollout-preflight.js";
import {
	type MigrationSettlement,
	mayStillChange,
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

export interface UpgradeRolloutHaltRequest {
	readonly reason: string;
	readonly abandonYards?: readonly string[];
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
	): PortResult<UpgradeRolloutHaltRequest | undefined>;
}

export interface YardOperatorContext {
	readonly rolloutId: string;
	readonly targetRelease: string;
	readonly ports: UpgradeRolloutPorts;
	readonly migrationJournal: DataMigrationJournal;
	readonly ledger: RolloutLedger;
	readonly clock: UpgradeRolloutClock;
	readonly haltRestores: () => Promise<boolean>;
}

interface Execution<Status> {
	readonly settlement: {
		readonly status: Status;
		readonly reasons: string[];
		readonly snapshot?: { ref: string; takenAt: string };
	};
	readonly unreplayed: UpgradeRolloutError | undefined;
}

interface BoundMigration {
	readonly migrationId: string;
	readonly binding: UpgradeRolloutMigrationBinding;
	readonly target: UpgradeRolloutMigrationTarget;
	readonly plan: DataMigrationPlan;
}

const PORT_ATTEMPTS = 5;
const PORT_RETRY_MS = 5_000;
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

function errorLabel(cause: unknown): string {
	if (!(cause instanceof Error)) return "non-Error thrown";
	return "code" in cause && cause.code !== undefined
		? `${cause.name}: ${cause.code}`
		: cause.name;
}

export async function askPort<T>(
	clock: UpgradeRolloutClock,
	ask: () => PortResult<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await ask();
		} catch (error) {
			if (attempt === PORT_ATTEMPTS) throw error;
			await clock.sleep(PORT_RETRY_MS);
		}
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

export class YardOperator {
	readonly #context: YardOperatorContext;

	constructor(context: YardOperatorContext) {
		this.#context = context;
	}

	async inspect(progress: YardProgress): Promise<void> {
		if (mayStillChange(progress)) return this.#inspectStarted(progress);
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
			if (result.status === "already-upgraded") {
				const [first, ...others] = await this.#unfinished(progress.yard);
				if (first !== undefined) {
					result = {
						status: "blocked",
						reasons: [first, ...others],
						reportDigest: result.reportDigest,
					};
				}
			}
		} catch (error) {
			progress.inspectionFailure = `the Yard could not be inspected: ${errorLabel(error)}`;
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
		const resumed = progress.started;
		if (!progress.started) {
			await this.inspect(progress);
			if (!readyToSettle(progress)) return;
			await this.#record({
				type: "upgrade-rollout.YardStarted",
				data: { yardId: progress.yard.yardId, at: this.#now() },
			});
		}
		if (progress.failure !== undefined) return this.rollBack(progress);
		if (resumed && (await this.#stopIfChangedByHand(progress))) return;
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

	async leaveUnsettled(progress: YardProgress, error: Error): Promise<void> {
		const reason =
			error instanceof UpgradeRolloutError
				? error.message
				: `the Yard could not be settled: ${errorLabel(error)}`;
		if (reason === progress.unsettledReason) return;
		await this.#record({
			type: "upgrade-rollout.YardUnsettled",
			data: { yardId: progress.yard.yardId, reason, at: this.#now() },
		});
	}

	async abandon(progress: YardProgress, request: string): Promise<void> {
		const before =
			progress.unsettledReason === undefined
				? ""
				: `; before that: ${progress.unsettledReason}`;
		await this.#needsOperator(
			progress,
			`an operator abandoned the Yard: ${request}; nothing more was changed on it${before}`,
		);
	}

	async healthy(progress: YardProgress, release: string): Promise<boolean> {
		const { ports, clock } = this.#context;
		const { yardId } = progress.yard;
		const { healthy } = await askPort(clock, () =>
			ports.probeHealth({ yardId, release }),
		);
		return healthy;
	}

	async rollBack(progress: YardProgress): Promise<void> {
		if (progress.rolledBack || progress.operatorReason !== undefined) return;
		if (await this.#stopIfChangedByHand(progress)) return;
		const blocker = await this.#restore(progress);
		if (blocker !== undefined) return this.#needsOperator(progress, blocker);
		await this.#record({
			type: "upgrade-rollout.YardRolledBack",
			data: { yardId: progress.yard.yardId, at: this.#now() },
		});
	}

	#needsOperator(progress: YardProgress, reason: string): Promise<void> {
		return this.#record({
			type: "upgrade-rollout.YardNeedsOperator",
			data: { yardId: progress.yard.yardId, reason, at: this.#now() },
		});
	}

	async #unfinished(yard: UpgradeRolloutYard): Promise<readonly string[]> {
		const reasons: string[] = [];
		for (const migration of yard.migrations) {
			const { migrationId, probes, ...statements } = migration.plan;
			const last = (["contract", "backfill", "expand"] as const).find(
				(phase) => statements[phase].length > 0,
			);
			if (last === undefined) continue;
			const probe = probes?.[last];
			if (probe === undefined) {
				reasons.push(
					`migration-unverified: ${migrationId} has no ${last} probe to show it completed`,
				);
				continue;
			}
			const { binding } = await this.#bind(yard.yardId, migration);
			if ((await binding.port.verify(probe)).length > 0) {
				reasons.push(
					`migration-incomplete: the ${last} phase of ${migrationId} is not in effect`,
				);
			}
		}
		return reasons;
	}

	async #inspectStarted(progress: YardProgress): Promise<void> {
		let installed: string;
		try {
			installed = await this.#installed(progress);
		} catch (error) {
			progress.inspectionFailure = `the Yard could not be inspected: ${errorLabel(error)}`;
			return;
		}
		await this.#stopIfUnexpected(progress, installed);
	}

	async #stopIfChangedByHand(progress: YardProgress): Promise<boolean> {
		const installed = await askPort(this.#context.clock, () =>
			this.#installed(progress),
		);
		return this.#stopIfUnexpected(progress, installed);
	}

	async #installed(progress: YardProgress): Promise<string> {
		return installedRelease(
			await this.#context.ports.inspectYard(progress.yard.yardId),
		);
	}

	async #stopIfUnexpected(
		progress: YardProgress,
		installed: string,
	): Promise<boolean> {
		progress.inspectionFailure = undefined;
		const expected = this.#expectedReleases(progress);
		if (expected.includes(installed)) return false;
		await this.#needsOperator(
			progress,
			`release ${installed} is installed where ${expected.join(" or ")} was expected, so nothing more was ${progress.upgraded ? "rolled back" : "changed"}`,
		);
		return true;
	}

	#expectedReleases(progress: YardProgress): readonly string[] {
		const { targetRelease } = this.#context;
		const previous = this.#previousRelease(progress);
		if (progress.rollbackSwapped || !progress.upgradeIntended) {
			return [previous];
		}
		return progress.upgradeSwapped && !progress.rollbackIntended
			? [targetRelease]
			: [targetRelease, previous];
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
			return `swap to release ${toRelease} failed: ${errorLabel(error)}`;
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
		const { clock, haltRestores } = this.#context;
		const bound = await this.#bind(yardId, migration);
		const { migrationId } = bound;
		await this.#record({
			type: "upgrade-rollout.MigrationIntended",
			data: { yardId, migrationId, at: this.#now() },
		});
		const deadline = Date.parse(this.#now()) + contractWaitMs;
		let { settlement, unreplayed } = await this.#advance(bound);
		while (
			settlement.status === "contract-blocked" &&
			Date.parse(this.#now()) < deadline
		) {
			await clock.sleep(CONTRACT_RETRY_MS);
			if (await haltRestores()) {
				settlement.reasons.push("the rollout halted during the wait");
				break;
			}
			({ settlement, unreplayed } = await this.#advance(bound));
		}
		await this.#record({
			type: "upgrade-rollout.MigrationSettled",
			data: { yardId, migrationId, ...settlement, at: this.#now() },
		});
		if (unreplayed !== undefined) throw unreplayed;
		return settlement;
	}

	async #advance(
		bound: BoundMigration,
	): Promise<Execution<MigrationSettlement["status"]>> {
		try {
			return await this.#execute(bound, bound.plan, bound.binding);
		} catch (error) {
			if (!(error instanceof SnapshotRefused)) throw error;
			return {
				settlement: { status: "snapshot-refused", reasons: [error.message] },
				unreplayed: undefined,
			};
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
		const { settlement: settled, unreplayed } = await this.#execute(
			bound,
			rollbackPlan(`${plan.migrationId}:rollback`),
			{
				port: rollbackPort(binding.port, snapshot),
				compatGate: binding.compatGate,
			},
		);
		if (unreplayed !== undefined) throw unreplayed;
		const { status, reasons } = settled;
		if (status === "completed" || status === "contract-blocked") {
			throw new Error(`rollback of ${plan.migrationId} ended ${status}`);
		}
		const settlement = { status, reasons };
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
	): Promise<Execution<DataMigrationResult["status"]>> {
		const { ports, migrationJournal, ledger, clock } = this.#context;
		const unreplayed: UpgradeRolloutError[] = [];
		try {
			const result = await executeDataMigration({
				...binding,
				plan,
				port: this.#fencedPort(binding.port),
				replayErasures: async (snapshot) => {
					try {
						return await askPort(clock, () =>
							ports.replayErasures(target, snapshot),
						);
					} catch (error) {
						const failure = new UpgradeRolloutError(
							"ERASURES_NOT_REPLAYED",
							`Yard ${target.yardId} migration ${target.migrationId}: snapshot ${snapshot.ref} was restored and erasures were not replayed (${errorLabel(error)}); rows erased since ${snapshot.takenAt} are live again until another run restores and replays`,
							{ cause: error },
						);
						unreplayed.push(failure);
						throw failure;
					}
				},
				journal: {
					load: (id) => ledger.whileLeading(() => migrationJournal.load(id)),
					append: (id, fact, expectedCount) =>
						ledger.whileLeading(() =>
							migrationJournal.append(id, fact, expectedCount),
						),
				},
				clock: () => this.#now(),
			});
			const { status, snapshot, blockedReasons } = result;
			const reasons = [...blockedReasons];
			if (
				status === "failed" &&
				snapshot !== undefined &&
				unreplayed.length === 0
			) {
				reasons.push(
					`the restore of snapshot ${snapshot.ref} did not report success; if it took effect, rows erased since ${snapshot.takenAt} are live again`,
				);
			}
			return {
				settlement: {
					status,
					reasons,
					...(snapshot === undefined
						? undefined
						: { snapshot: { ...snapshot } }),
				},
				unreplayed: unreplayed[0],
			};
		} catch (error) {
			if (unreplayed[0] !== undefined) throw unreplayed[0];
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
						`${errorLabel(error)}; its message is not journaled, look in the log of the schema port that bindMigration returned`,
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
