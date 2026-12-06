export const LEDGER_WORKFLOW = "provider-ledger.yml";
export const REFRESH_AFTER_MS = 50 * 60 * 1000;
const ACTIVE_STATUSES = new Set([
	"queued",
	"in_progress",
	"waiting",
	"pending",
	"requested",
]);

type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;
interface JsonObject {
	readonly [key: string]: JsonValue;
}

export type LedgerRun = Readonly<{
	status: string;
	conclusion: string | null;
	createdAt: string;
}>;

const tagOf = Object.prototype.toString;
function isObject(value: JsonValue | undefined): value is JsonObject {
	return tagOf.call(value) === "[object Object]";
}
function isText(value: JsonValue | undefined): value is string {
	return tagOf.call(value) === "[object String]";
}

export function parseLedgerRuns(page: JsonValue | undefined): LedgerRun[] {
	if (!isObject(page) || !Array.isArray(page.workflow_runs)) return [];
	const runs: LedgerRun[] = [];
	for (const run of page.workflow_runs) {
		if (!isObject(run) || !isText(run.status) || !isText(run.created_at))
			continue;
		runs.push({
			status: run.status,
			conclusion: isText(run.conclusion) ? run.conclusion : null,
			createdAt: run.created_at,
		});
	}
	return runs;
}

export type RefreshDecision = Readonly<{ dispatch: boolean; reason: string }>;

export function refreshDecision(
	runs: readonly LedgerRun[],
	nowMs: number,
): RefreshDecision {
	if (runs.some((run) => ACTIVE_STATUSES.has(run.status)))
		return { dispatch: false, reason: "a ledger run is already pending" };
	const newest = runs
		.filter((run) => run.status === "completed" && run.conclusion === "success")
		.map((run) => Date.parse(run.createdAt))
		.filter(Number.isFinite)
		.reduce((latest, created) => Math.max(latest, created), -Infinity);
	if (newest === -Infinity)
		return { dispatch: true, reason: "no successful ledger run in the page" };
	const ageMinutes = Math.round((nowMs - newest) / 60_000);
	return nowMs - newest > REFRESH_AFTER_MS
		? {
				dispatch: true,
				reason: `last successful ledger run ${ageMinutes} min ago`,
			}
		: { dispatch: false, reason: `ledger refreshed ${ageMinutes} min ago` };
}
