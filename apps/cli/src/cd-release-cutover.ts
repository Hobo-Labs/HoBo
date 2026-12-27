import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	ReasonRecordSchema,
	type Refusal,
} from "@hobo/cd-core";
import { assertActive, refuseUnchecked } from "@hobo/cd-core/authz";

export {
	type CutoverAuthority,
	createReleaseCutover,
	type ReleaseComparison,
	type ReleaseCutover,
} from "@hobo-labs/platform-sdk/operators";

export async function releaseHold(
	ctx: Pick<CdContext, "signal">,
	held: () => Promise<boolean>,
): Promise<Refusal | undefined> {
	try {
		assertActive(ctx);
		const answer = await held();
		assertActive(ctx);
		if (!answer) return;
	} catch (error) {
		return refuseUnchecked(error, ctx);
	}
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code: "REVOKED",
				message: "Release writer is on hold",
				remediation: "Check current cohort and worker authority",
			}),
		],
	};
}
