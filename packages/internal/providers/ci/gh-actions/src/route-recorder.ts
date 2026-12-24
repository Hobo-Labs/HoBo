import type { RunnerRouteEvent } from "@hobo/ci-core";
import type { RouteJournal } from "@hobo/ci-core/runner-order";

export const ROUTE_RECORD_LIMIT_MS = 1_000;

export type RouteRecorder = Readonly<{
	journal: Pick<RouteJournal, "record">;
	node: string;
	nowMs?: (() => number) | undefined;
	limitMs?: number | undefined;
	onFailure?: ((mode: string) => void) | undefined;
}>;

export async function recordRoute(
	recorder: RouteRecorder | undefined,
	mode: string,
	describe: (recorder: RouteRecorder) => RunnerRouteEvent,
): Promise<void> {
	if (!recorder) return;
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			recorder.journal.record(describe(recorder)),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("the route journal did not answer in time")),
					recorder.limitMs ?? ROUTE_RECORD_LIMIT_MS,
				);
			}),
		]);
	} catch {
		try {
			recorder.onFailure?.(mode);
		} catch {
			return;
		}
	} finally {
		clearTimeout(timer);
	}
}
