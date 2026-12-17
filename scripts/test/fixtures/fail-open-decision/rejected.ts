import { allowed, type Decision, denied } from "@hobo/core/decision";
import * as decisions from "@hobo/core/decision";

export function anyApprovalReleases(approvals: readonly boolean[]): Decision {
	return approvals.some((approved) => approved)
		? allowed()
		: denied("no approval");
}

export function firstObligationDecides(
	obligations: readonly string[],
): decisions.Decision {
	const satisfied = obligations.every((obligation) => {
		if (obligation === "waived") return true;
		return obligation === "satisfied";
	});
	return satisfied ? allowed() : denied("obligation unsatisfied");
}

export async function anyCheckPasses(
	checks: readonly string[],
): Promise<Decision> {
	return checks.some((check) => check === "passed")
		? allowed()
		: denied("no check passed");
}
