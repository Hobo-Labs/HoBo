import type { SubjectErased } from "../_generated/cue/lifecycle/types.js";
import type {
	TenantLifecycle,
	TenantLifecycleReconciliation,
} from "./lifecycle.js";

export interface RecoverableJournal<Report, Backup> {
	tick(): Promise<Report>;
	writer(): string | undefined;
	backups(): Promise<readonly Backup[]>;
	restore(input: {
		readonly into: string;
		readonly name?: string;
	}): Promise<Backup>;
}

export interface TenantRecoveryTick<Report> {
	readonly journal: Report;
	readonly reconciled?: TenantLifecycleReconciliation;
	readonly subjects: readonly SubjectErased[];
}

export interface TenantRecoveryService<Report, Backup> {
	tick(): Promise<TenantRecoveryTick<Report>>;
	backups(): Promise<readonly Backup[]>;
	restore(input: {
		readonly into: string;
		readonly name?: string;
	}): Promise<Backup>;
}

export function createTenantRecoveryService<Report, Backup>(options: {
	readonly journal: RecoverableJournal<Report, Backup>;
	readonly lifecycle: Pick<TenantLifecycle, "processErasures" | "reconcile">;
}): TenantRecoveryService<Report, Backup> {
	const { journal, lifecycle } = options;
	let reconciledWriter: string | undefined;
	let running: Promise<TenantRecoveryTick<Report>> | undefined;

	async function run(): Promise<TenantRecoveryTick<Report>> {
		const report = await journal.tick();
		const writer = journal.writer();
		if (writer !== undefined && writer === reconciledWriter)
			return { journal: report, subjects: await lifecycle.processErasures() };
		const reconciled = await lifecycle.reconcile();
		if (journal.writer() === writer) reconciledWriter = writer;
		return { journal: report, reconciled, subjects: reconciled.subjects };
	}

	return Object.freeze({
		tick() {
			running ??= run().finally(() => {
				running = undefined;
			});
			return running;
		},
		backups: () => journal.backups(),
		async restore(input: { readonly into: string; readonly name?: string }) {
			const restored = await journal.restore(input);
			reconciledWriter = undefined;
			return restored;
		},
	});
}
