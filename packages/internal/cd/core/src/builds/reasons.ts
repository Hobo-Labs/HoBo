import { create } from "@bufbuild/protobuf";
import { type ReasonRecord, ReasonRecordSchema } from "../_generated/cd_pb.js";
import type { Refusal } from "../ports.js";

export const BUILD_REASON = Object.freeze({
	releaseInvalid: "release-invalid",
	manifestInvalid: "build-manifest-invalid",
	secretInRecord: "build-secret-in-record",
	originInvalid: "build-origin-invalid",
	artifactsUnverified: "build-artifacts-unverified",
	notFound: "build-not-found",
	yanked: "build-yanked",
	retired: "build-retired",
	reasonRequired: "build-reason-required",
	campRequired: "build-camp-required",
	verificationNotPass: "build-qualification-requires-pass",
	verificationMismatch: "build-verification-mismatch",
	approvalExpiry: "build-approval-expiry-invalid",
	ungoverned: "build-action-ungoverned",
	unauthorized: "build-action-unauthorized",
	proposalOnly: "build-proposal-only",
	conflict: "build-journal-conflict",
	journalUnreadable: "build-journal-unreadable",
	releaseUntrusted: "build-release-untrusted",
} as const);

export type BuildReasonCode = (typeof BUILD_REASON)[keyof typeof BUILD_REASON];

export function reason(
	code: string,
	message: string,
	remediation: string,
	subject = "",
): ReasonRecord {
	return create(ReasonRecordSchema, { code, message, remediation, subject });
}

export function refuse(
	code: string,
	message: string,
	remediation: string,
	subject = "",
): Refusal {
	return { ok: false, reasons: [reason(code, message, remediation, subject)] };
}

export function refuseWith(
	head: ReasonRecord,
	causes: readonly ReasonRecord[],
): Refusal {
	return { ok: false, reasons: [head, ...causes] };
}
