type FailureStage =
	| "tick"
	| "repair"
	| "repair-database"
	| "repair-claims"
	| "repair-scanner";

interface WorkerFailureEvent {
	event: "hobo_ci_worker_failure";
	stage: FailureStage;
	scanner?: number;
	status?: number;
}

/** Log only fixed operation names and an allowlisted numeric GitHub status.
 * Exception text can contain database URLs, credentials, or webhook data. */
export function reportWorkerFailure(
	stage: FailureStage,
	error?: Error,
	scanner?: number,
) {
	const event: WorkerFailureEvent = {
		event: "hobo_ci_worker_failure",
		stage,
	};
	if (
		scanner !== undefined &&
		Number.isSafeInteger(scanner) &&
		scanner >= 0 &&
		scanner <= 9
	)
		event.scanner = scanner;
	if (error instanceof Error) {
		const match = /^GitHub deliveries lookup failed \((\d{3})\)$/.exec(
			error.message,
		);
		if (match?.[1]) {
			const status = Number(match[1]);
			if (status >= 100 && status <= 599) event.status = status;
		}
	}
	try {
		console.error(JSON.stringify(event));
	} catch {
		// Telemetry must never change repair, cleanup, or queue behavior.
	}
}

export async function runRepairs(
	repairs: readonly (() => Promise<{
		more: boolean;
		truncated: boolean;
		failed?: boolean;
		skipped?: boolean;
	}>)[],
	evidence?: {
		start(): Promise<string>;
		finish(index: number, ok: boolean, startedAt: string): Promise<void>;
	},
) {
	let failed = false,
		more = false,
		truncated = false;
	for (const [index, repair] of repairs.entries()) {
		let startedAt: string | undefined;
		try {
			startedAt = await evidence?.start();
			const result = await repair();
			if (result.failed)
				reportWorkerFailure("repair-scanner", undefined, index);
			failed ||= result.failed === true;
			more ||= result.more;
			truncated ||= result.truncated;
			if (evidence && startedAt) {
				if (result.failed || result.truncated)
					await evidence.finish(index, false, startedAt);
				else if (!result.more && !result.skipped)
					await evidence.finish(index, true, startedAt);
			}
		} catch (error) {
			reportWorkerFailure(
				"repair-scanner",
				error instanceof Error ? error : undefined,
				index,
			);
			failed = true;
			if (evidence && startedAt) await evidence.finish(index, false, startedAt);
		}
	}
	return { failed, more, truncated };
}
