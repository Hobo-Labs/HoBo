import type {
	DeploymentViewRow,
	ResourceLifecycle,
} from "../projections/deployment-view.js";
import { computeDrift } from "../projections/drift-view.js";

export type DeploymentCondition =
	| "as-planned"
	| "changing"
	| "stalled"
	| "needs-attention"
	| "ended"
	| "unknown";

export const STALLED_AFTER_MS = 3_600_000;

const TROUBLED: ReadonlySet<ResourceLifecycle> = new Set([
	"failed",
	"reconciliation-required",
]);

export function recordedCondition(
	row: DeploymentViewRow,
): Exclude<DeploymentCondition, "stalled"> {
	switch (row.status) {
		case "needs-human":
		case "rejected":
			return "needs-attention";
		case "rolled-back":
			return "ended";
		case "requested":
		case "planned":
		case "rolling-back":
		case "pruning":
			return Object.values(row.resources).some((state) => TROUBLED.has(state))
				? "needs-attention"
				: "changing";
		case "deployed":
			switch (computeDrift(row).status) {
				case "in-sync":
					return "as-planned";
				case "converging":
					return "changing";
				case "out-of-sync":
					return "needs-attention";
				case "unknown":
					return "unknown";
			}
	}
}

export function conditionAt(
	recorded: Exclude<DeploymentCondition, "stalled">,
	lastEventAt: string,
	nowMs: number,
): DeploymentCondition {
	return recorded === "changing" &&
		!(nowMs - Date.parse(lastEventAt) < STALLED_AFTER_MS)
		? "stalled"
		: recorded;
}
