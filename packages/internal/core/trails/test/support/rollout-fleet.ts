import { createMemoryMigrationJournal } from "@hobo/data-core";
import type {
	DataMigrationJournal,
	SchemaApplyPort,
	SchemaPhase,
	UpgradeDryRunRequest,
	UpgradeRolloutClock,
	UpgradeRolloutFact,
	UpgradeRolloutJournal,
	UpgradeRolloutMigrationTarget,
	UpgradeRolloutPlanInput,
	UpgradeRolloutPorts,
	UpgradeRolloutReleaseSwap,
	UpgradeRolloutYard,
} from "../../src/index.js";
import { UPGRADE_DRY_RUN_FIXTURES } from "../../src/index.js";

export const FROM_RELEASE = "1.0.0";
export const TARGET_RELEASE = "1.1.0";

export function preflightRequest(
	overrides: Partial<UpgradeDryRunRequest["compatibility"]> = {},
): UpgradeDryRunRequest {
	const clean = UPGRADE_DRY_RUN_FIXTURES.cleanUpgrade;
	return {
		...clean,
		compatibility: {
			...clean.compatibility,
			currentVersion: FROM_RELEASE,
			targetVersion: TARGET_RELEASE,
			...overrides,
		},
	};
}

export function memoryRolloutJournal(): UpgradeRolloutJournal {
	const streams = new Map<string, UpgradeRolloutFact[]>();
	return {
		load: (rolloutId) => structuredClone(streams.get(rolloutId) ?? []),
		count: (rolloutId) => streams.get(rolloutId)?.length ?? 0,
		append(rolloutId, fact, expectedCount) {
			const stream = streams.get(rolloutId) ?? [];
			if (stream.length !== expectedCount) throw new Error("stream moved");
			streams.set(rolloutId, [...stream, structuredClone(fact)]);
		},
	};
}

export function manualClock(
	start = "2026-12-01T00:00:00.000Z",
): UpgradeRolloutClock & { readonly slept: number[] } {
	let current = Date.parse(start);
	const slept: number[] = [];
	return {
		slept,
		now: () => new Date(current).toISOString(),
		async sleep(milliseconds) {
			slept.push(milliseconds);
			current += milliseconds;
		},
	};
}

export function yard(
	yardId: string,
	...migrationIds: readonly string[]
): UpgradeRolloutYard {
	return {
		yardId,
		migrations: (migrationIds.length === 0 ? ["orders"] : migrationIds).map(
			(migrationId) => ({
				tenant: "acme",
				plan: {
					migrationId,
					expand: [`${migrationId}:expand`],
					backfill: [`${migrationId}:backfill`],
					contract: [`${migrationId}:contract`],
					verify: { afterBackfill: "always-clean" },
					probes: {
						expand: `${migrationId}:expand`,
						backfill: `${migrationId}:backfill`,
						contract: `${migrationId}:contract`,
					},
				},
			}),
		),
	};
}

export function rolloutPlan(
	overrides: Partial<UpgradeRolloutPlanInput> = {},
): UpgradeRolloutPlanInput {
	return {
		rolloutId: "release-1.1.0",
		targetRelease: TARGET_RELEASE,
		canary: yard("canary"),
		waves: [
			{
				yards: [yard("yard-a"), yard("yard-b")],
				maxParallelism: 1,
				failureBudget: 0,
			},
			{ yards: [yard("yard-c")], maxParallelism: 1, failureBudget: 0 },
		],
		soakMs: 60_000,
		upgradedYardsOnHalt: "keep",
		...overrides,
	};
}

export interface YardRecord {
	release: string;
	applied: readonly string[];
	readonly history: string[];
	readonly snapshots: Map<string, readonly string[]>;
}

export class LeaseHeld extends Error {}

export class RolloutFleet {
	readonly clock = manualClock();
	readonly journal = memoryRolloutJournal();
	readonly migrationJournal: DataMigrationJournal =
		createMemoryMigrationJournal();
	readonly yards = new Map<string, YardRecord>();
	readonly swaps: UpgradeRolloutReleaseSwap[] = [];
	readonly erasureReplays: string[] = [];
	readonly inspected: string[] = [];
	readonly unhealthy = new Set<string>();
	readonly preflights = new Map<string, UpgradeDryRunRequest>();
	readonly brokenRestores = new Set<string>();
	readonly failingStatements = new Set<string>();
	readonly #leases = new Set<string>();
	sourceSchemaReaders = (_yard: YardRecord): readonly string[] => [];
	haltReason: string | undefined;

	record(yardId: string): YardRecord {
		const existing = this.yards.get(yardId);
		if (existing !== undefined) return existing;
		const created: YardRecord = {
			release: FROM_RELEASE,
			applied: [],
			history: [],
			snapshots: new Map(),
		};
		this.yards.set(yardId, created);
		return created;
	}

	ports(): UpgradeRolloutPorts {
		return {
			lease: async (rolloutId, run) => {
				if (this.#leases.has(rolloutId)) throw new LeaseHeld();
				this.#leases.add(rolloutId);
				try {
					return await run();
				} finally {
					this.#leases.delete(rolloutId);
				}
			},
			inspectYard: (yardId) => {
				this.inspected.push(yardId);
				return (
					this.preflights.get(yardId) ??
					preflightRequest({
						currentVersion: this.yards.get(yardId)?.release ?? FROM_RELEASE,
					})
				);
			},
			bindMigration: (target) => ({
				port: this.#schemaPort(target),
				compatGate: () => ({
					gateId: `readers:${target.yardId}`,
					consumersOnSourceSchema: this.sourceSchemaReaders(
						this.record(target.yardId),
					),
					verifiedAt: this.clock.now(),
				}),
			}),
			replayErasures: ({ yardId }, snapshot) => {
				this.erasureReplays.push(`${yardId}:${snapshot.ref}`);
				return 1;
			},
			swapRelease: (swap) => {
				this.swaps.push(swap);
				this.record(swap.yardId).release = swap.toRelease;
			},
			probeHealth: ({ yardId, release }) => ({
				healthy:
					this.record(yardId).release === release &&
					!this.unhealthy.has(`${yardId}@${release}`),
			}),
			requestedHalt: () =>
				this.haltReason === undefined ? undefined : { reason: this.haltReason },
		};
	}

	#schemaPort({
		yardId,
		migrationId,
	}: UpgradeRolloutMigrationTarget): SchemaApplyPort {
		const record = this.record(yardId);
		return {
			snapshot: () => {
				const ref = `${migrationId}#${record.snapshots.size}`;
				record.snapshots.set(ref, record.applied);
				return { ref, takenAt: this.clock.now() };
			},
			applyPhase: (phase: SchemaPhase, statements) => {
				for (const statement of statements) {
					if (this.failingStatements.has(`${yardId}/${statement}`)) {
						throw new Error("statement refused");
					}
				}
				record.applied = [...record.applied, ...statements];
				record.history.push(...statements);
				return { phase, statements: statements.length, changes: 0 };
			},
			verify: (query) =>
				query === "always-clean" || record.applied.includes(query)
					? []
					: [{ missing: query }],
			restore: ({ ref }) => {
				const saved = record.snapshots.get(ref);
				if (saved === undefined || this.brokenRestores.has(yardId)) {
					throw new Error("snapshot unavailable");
				}
				record.applied = saved;
				record.history.push(`restore:${ref}`);
			},
		};
	}
}

export class ProcessDied extends Error {}

export class ControllerProcess {
	writes = 0;
	readonly #dieAt: number;
	readonly #landsLastWrite: boolean;
	#dead = false;

	constructor(dieAt: number, landsLastWrite: boolean) {
		this.#dieAt = dieAt;
		this.#landsLastWrite = landsLastWrite;
	}

	async #write(append: () => void | Promise<void>): Promise<void> {
		this.#assertAlive();
		this.writes += 1;
		if (this.writes !== this.#dieAt) return append();
		this.#dead = true;
		if (this.#landsLastWrite) await append();
		throw new ProcessDied();
	}

	#assertAlive(): void {
		if (this.#dead) throw new ProcessDied();
	}

	journal(durable: DataMigrationJournal): DataMigrationJournal {
		return {
			load: (id) => {
				this.#assertAlive();
				return durable.load(id);
			},
			append: (id, fact, expectedCount) =>
				this.#write(() => durable.append(id, fact, expectedCount)),
		};
	}

	rolloutJournal(durable: UpgradeRolloutJournal): UpgradeRolloutJournal {
		return {
			...this.journal(durable),
			count: (id) => {
				this.#assertAlive();
				return durable.count(id);
			},
		};
	}

	ports(durable: UpgradeRolloutPorts): UpgradeRolloutPorts {
		return {
			...durable,
			bindMigration: (target) => {
				this.#assertAlive();
				return durable.bindMigration(target);
			},
			swapRelease: (swap) => {
				this.#assertAlive();
				return durable.swapRelease(swap);
			},
		};
	}
}
