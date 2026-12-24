import { ReconcileStatus, SetOrigin } from "../_generated/cd_pb.js";
import type { BuildId, CampId, DesiredStateReader } from "../ports.js";

export type RevisionReader = Pick<DesiredStateReader, "current" | "status">;

export type RevisionStanding = "observed" | "superseded" | "unobserved";

export async function revisionStanding(
	desired: RevisionReader | undefined,
	revision: Readonly<{ campId: CampId; buildId: BuildId; setId: string }>,
): Promise<RevisionStanding> {
	if (!desired) return "unobserved";
	const current = await desired.current(revision.campId);
	if (
		current?.campId !== revision.campId ||
		current.setId !== revision.setId ||
		current.buildId !== revision.buildId ||
		current.origin === SetOrigin.TEARDOWN
	)
		return "superseded";
	const observed = await desired.status(revision.campId);
	return observed?.campId === revision.campId &&
		observed.setId === revision.setId &&
		observed.status === ReconcileStatus.CONVERGED
		? "observed"
		: "unobserved";
}
