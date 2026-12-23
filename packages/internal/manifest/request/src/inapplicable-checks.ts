import type { SelectionCandidate } from "./candidate.js";

export const INAPPLICABLE_CHECK_REASONS = [
	"no-export-path",
	"no-credential-survives-claim",
	"no-proof-of-work",
	"expiry-documented-by-provider",
] as const;

export type InapplicableCheckReason =
	(typeof INAPPLICABLE_CHECK_REASONS)[number];

export const INAPPLICABLE_CHECKS = {
	"binding.rotation-preserves-identity": "no-credential-survives-claim",
	"bootstrap.proof-of-work-bounded": "no-proof-of-work",
	"bootstrap.provider-reported-expiry": "expiry-documented-by-provider",
	"migration.cutover-after-verification": "no-export-path",
	"migration.export-integrity-digest": "no-export-path",
	"migration.import-verified-at-distinct-destination": "no-export-path",
	"migration.source-survives-failed-import": "no-export-path",
	"portability.export-profile": "no-export-path",
} as const satisfies Readonly<Record<string, InapplicableCheckReason>>;

export type InapplicableCheck = keyof typeof INAPPLICABLE_CHECKS;

export type InapplicableChecks = {
	readonly [check in InapplicableCheck]?: InapplicableCheckReason;
};

export type InapplicableCheckFacts = Pick<
	SelectionCandidate,
	| "continuity"
	| "migrationProfiles"
	| "structuredCapabilities"
	| "supportsExport"
	| "supportsRotation"
>;

const ANONYMOUS_BOOTSTRAPS: readonly string[] = [
	"anonymous-claimable",
	"public-anonymous-claimable",
];

const CONTRADICTIONS = {
	"no-export-path": (facts) =>
		facts.supportsExport || facts.migrationProfiles.length > 0
			? "the product declares an export or migration path"
			: undefined,
	"no-credential-survives-claim": (facts) => {
		if (facts.supportsRotation) return "the product declares rotation";
		return facts.continuity.credentials === "revoked" ||
			facts.continuity.credentials === "not-applicable"
			? undefined
			: `the product's credentials are ${facts.continuity.credentials} after a claim`;
	},
	"no-proof-of-work": (facts) => {
		const bootstrap = facts.structuredCapabilities.bootstrap;
		return ANONYMOUS_BOOTSTRAPS.some((name) => name === bootstrap)
			? undefined
			: `the product declares bootstrap ${JSON.stringify(bootstrap)}, which does not rule out proof of work`;
	},
	"expiry-documented-by-provider": (facts) => {
		const { expirySource, claimDeadlineHours } = facts.structuredCapabilities;
		if (expirySource !== "documented-window") {
			return `the product declares expirySource ${JSON.stringify(expirySource)}`;
		}
		return Number.isFinite(claimDeadlineHours) && Number(claimDeadlineHours) > 0
			? undefined
			: "the product declares no documented claimDeadlineHours";
	},
} satisfies Readonly<
	Record<
		InapplicableCheckReason,
		(facts: InapplicableCheckFacts) => string | undefined
	>
>;

export function isInapplicableCheck(check: string): check is InapplicableCheck {
	return Object.hasOwn(INAPPLICABLE_CHECKS, check);
}

export function inapplicableCheckRefusal(
	facts: InapplicableCheckFacts,
	check: string,
	reason: string,
): string | undefined {
	if (!isInapplicableCheck(check)) {
		return `check ${check} applies to every product and cannot be excused`;
	}
	const admitted = INAPPLICABLE_CHECKS[check];
	if (reason !== admitted) {
		return `check ${check} can only be excused by ${admitted}, not ${JSON.stringify(reason)}`;
	}
	const contradiction = CONTRADICTIONS[admitted](facts);
	return contradiction === undefined
		? undefined
		: `check ${check} cannot be excused by ${admitted}: ${contradiction}`;
}
