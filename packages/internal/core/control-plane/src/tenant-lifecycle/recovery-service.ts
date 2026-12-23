import type {
	SubjectErasureReport,
	TenantErasureFailure,
	TenantLifecycle,
	TenantLifecycleReconciliation,
} from "./lifecycle.js";

export interface JournalTick {
	readonly assignment?: { readonly active?: string | undefined } | undefined;
}

export interface RecoverableJournal<Report extends JournalTick, Backup> {
	tick(): Promise<Report>;
	backups(): Promise<readonly Backup[]>;
	restore(input: {
		readonly into: string;
		readonly name?: string;
	}): Promise<Backup>;
}

export interface TenantRecoveryTick<Report> {
	readonly journal: Report;
	readonly reconciled?: TenantLifecycleReconciliation;
	readonly erasures: SubjectErasureReport | { readonly unavailable: string };
}

export interface TenantRecoveryService<Report extends JournalTick, Backup> {
	tick(): Promise<TenantRecoveryTick<Report>>;
	backups(): Promise<readonly Backup[]>;
	restore(input: {
		readonly into: string;
		readonly name?: string;
	}): Promise<Backup>;
}

export function createTenantRecoveryService<
	Report extends JournalTick,
	Backup,
>(options: {
	readonly journal: RecoverableJournal<Report, Backup>;
	readonly lifecycle: Pick<TenantLifecycle, "processErasures" | "reconcile">;
}): TenantRecoveryService<Report, Backup> {
	const { journal, lifecycle } = options;
	let reconciledWriter: string | undefined;
	let outstanding: readonly TenantErasureFailure[] = [];
	let running: Promise<TenantRecoveryTick<Report>> | undefined;

	function withOutstanding(report: SubjectErasureReport): SubjectErasureReport {
		const current = new Set(report.failures.map(({ eventId }) => eventId));
		return {
			...report,
			failures: [
				...report.failures,
				...outstanding.filter(
					({ eventId }) => eventId === undefined || !current.has(eventId),
				),
			],
		};
	}

	async function run(): Promise<TenantRecoveryTick<Report>> {
		const report = await journal.tick();
		const writer = report.assignment?.active;
		try {
			if (writer !== undefined && writer === reconciledWriter)
				return {
					journal: report,
					erasures: withOutstanding(await lifecycle.processErasures()),
				};
			const reconciled = await lifecycle.reconcile();
			reconciledWriter = writer;
			outstanding = reconciled.failures.filter(
				({ source }) => source !== "request",
			);
			return { journal: report, reconciled, erasures: reconciled };
		} catch (error) {
			return {
				journal: report,
				erasures: {
					unavailable: error instanceof Error ? error.message : String(error),
				},
			};
		}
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
