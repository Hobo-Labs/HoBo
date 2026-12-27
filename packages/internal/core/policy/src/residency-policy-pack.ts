export const RESIDENCY_POLICY_PACK_ID = "hobo.policy.residency/v1";

export interface ResidencyVerdictInput {
	readonly ok: boolean;
	readonly code?: string;
	readonly region: string;
	readonly regionJurisdictions: readonly string[];
	readonly remediation?: string;
}

export interface ResidencyPolicyPack {
	readonly id: typeof RESIDENCY_POLICY_PACK_ID;
	readonly enforceForClassifications: readonly string[];
	readonly denyUnmappedRegions: boolean;
}

export const DEFAULT_RESIDENCY_POLICY_PACK: ResidencyPolicyPack = Object.freeze(
	{
		id: RESIDENCY_POLICY_PACK_ID,
		enforceForClassifications: Object.freeze(["pii", "phi", "pci", "secret"]),
		denyUnmappedRegions: true,
	},
);

export interface ResidencyEvidenceObligation {
	readonly kind: "residency-evidence";
	readonly region: string;
	readonly jurisdictions: readonly string[];
	readonly classification: string;
}

export interface ResidencyPolicyEvaluation {
	readonly allowed: boolean;
	readonly effect: "allow" | "warn" | "deny";
	readonly ruleId: string;
	readonly reasons: readonly string[];
	readonly obligations: readonly ResidencyEvidenceObligation[];
}

export function evaluateResidencyPolicy(input: {
	readonly pack?: ResidencyPolicyPack;
	readonly classification: string;
	readonly verdict: ResidencyVerdictInput;
}): ResidencyPolicyEvaluation {
	const pack = input.pack ?? DEFAULT_RESIDENCY_POLICY_PACK;
	const regulated = pack.enforceForClassifications.includes(
		input.classification,
	);
	const ruleId = `${pack.id}:classification-region`;

	if (!input.verdict.ok) {
		const reason =
			input.verdict.remediation ??
			`residency conflict (${input.verdict.code ?? "unknown"}) in region ${input.verdict.region}`;
		const unmapped = input.verdict.code === "region-unmapped";
		const deny = regulated || (unmapped && pack.denyUnmappedRegions);
		return Object.freeze({
			allowed: !deny,
			effect: deny ? ("deny" as const) : ("warn" as const),
			ruleId,
			reasons: Object.freeze([
				deny
					? `'${input.classification}' data would land outside its allowed jurisdictions: ${reason}`
					: `residency warning for '${input.classification}' data: ${reason}`,
			]),
			obligations: Object.freeze([]),
		});
	}

	return Object.freeze({
		allowed: true,
		effect: "allow" as const,
		ruleId,
		reasons: Object.freeze([]),
		obligations: Object.freeze([
			Object.freeze({
				kind: "residency-evidence",
				region: input.verdict.region,
				jurisdictions: Object.freeze([...input.verdict.regionJurisdictions]),
				classification: input.classification,
			}),
		]),
	});
}
