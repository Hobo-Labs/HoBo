import { create } from "@bufbuild/protobuf";
import {
	type ReasonStructuredDetail,
	ReasonStructuredDetailSchema,
} from "@hobo/cd-core";
import { RESOLVER_ERROR_CODES } from "@hobo/core";
import {
	JWT_DETECTOR,
	PRIVATE_KEY_DETECTOR,
	redactProviderText,
} from "@hobo/redaction";
import { hasProviderCredentialPrefix } from "@hobo/secrets-locators/credential-patterns";
import { checkHttpStatusScope } from "./_generated/cue/release/parse.js";
import type { ReleaseBuildFields } from "./_generated/release_reason_pb.js";
import {
	formatOciBlockedDetail,
	validateOciReasonStructuredDetail,
} from "./release-oci-detail.js";

export const RELEASE_BUILD_DETAIL_KINDS = [
	"scope-not-allowed",
	"credential-unresolved",
	"repository-mismatch",
	"missing-GITHUB_REPOSITORY",
	"missing-GITHUB_TOKEN",
	"github-credential-rejected",
	"github-permission-missing",
	"github-rate-limited",
	"github-pages-disabled",
	"github-pages-source-mismatch",
	"github-ref-not-fast-forward",
	"github-pages-build-errored",
	"github-pages-deployment-failed",
	"github-pages-artifact-unavailable",
	"github-file-too-large",
	"github-reply-lost",
	"github-http-status",
] as const;

export type ReleaseBuildDetailKind =
	(typeof RELEASE_BUILD_DETAIL_KINDS)[number];

const RELEASE_PROBE_SCOPE = "release-probe";
const CD_REALIZE_SCOPE =
	/^cd-realize:[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?$/u;
const CREDENTIAL_REF =
	/^(github-app:\/\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}|owner:\/\/[A-Z][A-Z0-9_]{0,63})$/u;

const MAX_CREDENTIAL_REF_LEN = 153;
const MAX_SCOPE_LEN = 138;

const RELEASE_BUILD_VERDICT_CODE = /^[a-z0-9][a-z0-9._:-]{0,63}$/u;
const RESOLVER_VERDICT_CODES = new Set<string>(RESOLVER_ERROR_CODES);

const SIG_OR_HMAC = /(?:\?|&)(?:sig|hmac)=/iu;
const LONG_HIGH_ENTROPY =
	/(?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9+/]{48,}={0,2}|[A-Za-z0-9_-]{48,})(?:[^A-Za-z0-9_]|$)/u;

export function isSingleLineBounded(text: string, maxLen: number): boolean {
	const trimmed = text.trim();
	return (
		trimmed.length > 0 &&
		trimmed.length <= maxLen &&
		!trimmed.includes("\n") &&
		!trimmed.includes("\r")
	);
}

export function isValidReleaseBuildCredentialRef(ref: string): boolean {
	return (
		isSingleLineBounded(ref, MAX_CREDENTIAL_REF_LEN) && CREDENTIAL_REF.test(ref)
	);
}

export function isValidReleaseBuildScope(scope: string): boolean {
	if (!isSingleLineBounded(scope, MAX_SCOPE_LEN)) return false;
	return scope === RELEASE_PROBE_SCOPE || CD_REALIZE_SCOPE.test(scope);
}

export function isReleaseBuildScopeAllowed(
	scope: string,
	allowedScopes: ReadonlySet<string>,
): boolean {
	return isValidReleaseBuildScope(scope) && allowedScopes.has(scope.trim());
}

function isReleaseBuildDetailKind(
	value: string,
): value is ReleaseBuildDetailKind {
	return RELEASE_BUILD_DETAIL_KINDS.some((kind) => kind === value);
}

export function releaseBuildDetailKindOf(
	value: string,
): ReleaseBuildDetailKind | undefined {
	return isReleaseBuildDetailKind(value) ? value : undefined;
}

function isValidStructuredScope(
	kind: ReleaseBuildDetailKind,
	requestedScope: string,
): boolean {
	if (kind === "repository-mismatch")
		return isValidReleaseBuildCredentialRef(requestedScope);
	if (kind === "github-http-status")
		return checkHttpStatusScope(requestedScope).ok;
	return isValidReleaseBuildScope(requestedScope);
}

export type ReleaseBuildStructuredInput = Readonly<
	Omit<ReleaseBuildFields, "$typeName" | "$unknown">
>;

export function releaseBuildStructuredFromFields(
	fields: ReleaseBuildStructuredInput,
): ReasonStructuredDetail | undefined {
	const credentialRef = fields.credentialRef.trim();
	const requestedScope = fields.requestedScope.trim();
	const detailKind = fields.detailKind.trim();
	if (!credentialRef || !requestedScope || !detailKind) return undefined;
	return validateReasonStructuredDetail(
		create(ReasonStructuredDetailSchema, {
			credentialRef,
			requestedScope,
			detailKind,
		}),
	);
}

export function validateReasonStructuredDetail(
	detail: ReasonStructuredDetail | undefined,
): ReasonStructuredDetail | undefined {
	if (!detail) return undefined;
	const oci = validateOciReasonStructuredDetail(detail);
	if (oci) return oci;
	const credentialRef = detail.credentialRef?.trim() ?? "";
	const requestedScope = detail.requestedScope?.trim() ?? "";
	const kind = releaseBuildDetailKindOf(detail.detailKind?.trim() ?? "");
	if (
		!kind ||
		!isValidReleaseBuildCredentialRef(credentialRef) ||
		!isValidStructuredScope(kind, requestedScope)
	)
		return undefined;
	return create(ReasonStructuredDetailSchema, {
		credentialRef,
		requestedScope,
		detailKind: kind,
	});
}

export function formatReleaseBuildBlockedDetail(
	code: string,
	detail: ReasonStructuredDetail,
): string {
	const validated = validateReasonStructuredDetail(detail);
	if (!validated) return code.trim() || "unknown";
	if (validated.detailKind.startsWith("oci-"))
		return formatOciBlockedDetail(code, validated);
	if (validated.detailKind === "repository-mismatch") {
		const scope = validated.requestedScope;
		const expectedRepository = scope.startsWith("github-app://")
			? scope.slice("github-app://".length)
			: scope;
		return `${code}: credential=${validated.credentialRef} expected-repository=${expectedRepository} repository-mismatch`;
	}
	if (validated.detailKind === "github-http-status")
		return `${code}: provider=github pages-reason=${validated.detailKind} http=${validated.requestedScope} credential=${validated.credentialRef}`;
	if (validated.detailKind.startsWith("github-"))
		return `${code}: provider=github pages-reason=${validated.detailKind} scope=${validated.requestedScope} credential=${validated.credentialRef}`;
	return `${code}: credential=${validated.credentialRef} scope=${validated.requestedScope} ${validated.detailKind}`;
}

export function formatReleaseBuildBlockedReason(
	code: string | undefined,
	detail: ReasonStructuredDetail | undefined,
): string {
	const trimmedCode = code?.trim() || "unknown";
	const validated = validateReasonStructuredDetail(detail);
	return validated
		? formatReleaseBuildBlockedDetail(trimmedCode, validated)
		: trimmedCode;
}

const RELEASE_BUILD_CREDENTIAL_CAPTURE =
	"(github-app://[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}|owner://[A-Z][A-Z0-9_]{0,63})";
const PARSE_SCOPE_NOT_ALLOWED = new RegExp(
	`^release builds refuses ${RELEASE_BUILD_CREDENTIAL_CAPTURE}: scope ([^ ]+) is not allowed for workflow github-app credentials$`,
	"u",
);
const PARSE_CREDENTIAL_UNRESOLVED = new RegExp(
	`^release builds do not resolve credential ${RELEASE_BUILD_CREDENTIAL_CAPTURE} \\(([^)]+)\\)$`,
	"u",
);
const PARSE_REPO_MISMATCH = new RegExp(
	`^release builds refuses ${RELEASE_BUILD_CREDENTIAL_CAPTURE}: expected github-app://([^ ]+)$`,
	"u",
);
const PARSE_MISSING_REPOSITORY = new RegExp(
	`^release builds need GITHUB_REPOSITORY to authorize ${RELEASE_BUILD_CREDENTIAL_CAPTURE} \\(([^)]+)\\)$`,
	"u",
);
const PARSE_MISSING_TOKEN = new RegExp(
	`^release builds need GITHUB_TOKEN to authorize ${RELEASE_BUILD_CREDENTIAL_CAPTURE} \\(([^)]+)\\)$`,
	"u",
);

export function parseReleaseBuildAuthorMessage(
	message: string,
	allowedScopes: ReadonlySet<string>,
):
	| Readonly<{
			credentialRef: string;
			requestedScope: string;
			detailKind: ReleaseBuildDetailKind;
	  }>
	| undefined {
	const text = message.trim();
	const toDetail = (
		credentialRef: string,
		requestedScope: string,
		detailKind: ReleaseBuildDetailKind,
	) => {
		if (!isValidReleaseBuildCredentialRef(credentialRef)) return undefined;
		if (detailKind === "scope-not-allowed") {
			if (!isValidReleaseBuildScope(requestedScope)) return undefined;
		} else if (!isReleaseBuildScopeAllowed(requestedScope, allowedScopes)) {
			return undefined;
		}
		return { credentialRef, requestedScope, detailKind };
	};
	const scopeDenied = PARSE_SCOPE_NOT_ALLOWED.exec(text);
	if (scopeDenied)
		return toDetail(
			scopeDenied[1] ?? "",
			scopeDenied[2] ?? "",
			"scope-not-allowed",
		);
	const unresolved = PARSE_CREDENTIAL_UNRESOLVED.exec(text);
	if (unresolved)
		return toDetail(
			unresolved[1] ?? "",
			unresolved[2] ?? "",
			"credential-unresolved",
		);
	const repoMismatch = PARSE_REPO_MISMATCH.exec(text);
	if (repoMismatch) {
		const credentialRef = repoMismatch[1] ?? "";
		const expectedRepository = `github-app://${(repoMismatch[2] ?? "").trim()}`;
		if (
			!isValidReleaseBuildCredentialRef(credentialRef) ||
			!isValidReleaseBuildCredentialRef(expectedRepository)
		)
			return undefined;
		return {
			credentialRef,
			requestedScope: expectedRepository,
			detailKind: "repository-mismatch",
		};
	}
	const missingRepository = PARSE_MISSING_REPOSITORY.exec(text);
	if (missingRepository)
		return toDetail(
			missingRepository[1] ?? "",
			missingRepository[2] ?? "",
			"missing-GITHUB_REPOSITORY",
		);
	const missingToken = PARSE_MISSING_TOKEN.exec(text);
	if (missingToken)
		return toDetail(
			missingToken[1] ?? "",
			missingToken[2] ?? "",
			"missing-GITHUB_TOKEN",
		);
	return undefined;
}

export class ReleaseBuildBlockedError extends Error {
	readonly detailKind: ReleaseBuildDetailKind;
	readonly credentialRef: string;
	readonly requestedScope: string;

	constructor(
		detailKind: ReleaseBuildDetailKind,
		credentialRef: string,
		requestedScope: string,
	) {
		super("The realizer reported a condition.");
		this.name = "ReleaseBuildBlockedError";
		this.detailKind = detailKind;
		this.credentialRef = credentialRef;
		this.requestedScope = requestedScope;
	}

	toStructuredDetail(): ReasonStructuredDetail {
		return create(ReasonStructuredDetailSchema, {
			credentialRef: this.credentialRef,
			requestedScope: this.requestedScope,
			detailKind: this.detailKind,
		});
	}
}

export type ReleaseBuildRefusal = Readonly<{
	code: string;
	structured?: ReasonStructuredDetail;
}>;

// oxlint-disable-next-line anti-slop/no-unknown-parameters
export function releaseBuildRefusalOf(error: unknown): ReleaseBuildRefusal {
	if (error instanceof ReleaseBuildBlockedError) {
		const structured = validateReasonStructuredDetail(
			error.toStructuredDetail(),
		);
		if (structured) {
			return { code: "realize-failed", structured };
		}
	}
	return { code: "realize-failed" };
}

export function releaseBuildLogLooksSensitive(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	const redacted = redactProviderText(trimmed);
	if (
		JWT_DETECTOR.test(trimmed) ||
		PRIVATE_KEY_DETECTOR.test(trimmed) ||
		JWT_DETECTOR.test(redacted) ||
		PRIVATE_KEY_DETECTOR.test(redacted)
	)
		return true;
	if (hasProviderCredentialPrefix(trimmed)) return true;
	if (SIG_OR_HMAC.test(trimmed)) return true;
	if (LONG_HIGH_ENTROPY.test(trimmed)) return true;
	return false;
}

export function sanitizeReleaseBuildVerdictCodes(
	codes: readonly string[],
): string[] {
	return codes
		.map((code) => code.replaceAll(/[\r\n]/gu, "").trim())
		.filter((code) => {
			if (code.length === 0) return false;
			if (RESOLVER_VERDICT_CODES.has(code)) return true;
			return RELEASE_BUILD_VERDICT_CODE.test(code);
		});
}

export function releaseBuildVerdictCodesForAnnounce(
	codes: readonly string[],
	message: string,
): string[] {
	const sanitized = sanitizeReleaseBuildVerdictCodes(codes);
	if (sanitized.length > 0) return sanitized;
	const trimmed = message.trim();
	if (RESOLVER_VERDICT_CODES.has(trimmed)) return [trimmed];
	return [];
}

export function releaseBuildLogFragment(text: string | undefined): string {
	const trimmed = text?.trim() ?? "";
	if (!trimmed) return "";
	const singleLine = trimmed.replaceAll(/[\r\n]/gu, " ").trim();
	if (!singleLine) return "";
	const redacted = redactProviderText(singleLine);
	if (redacted !== singleLine || releaseBuildLogLooksSensitive(singleLine))
		return "";
	return singleLine;
}
