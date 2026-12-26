import type {
	ParsedDeploymentRelease,
	ParsedReleaseStop,
} from "./_generated/cue/data_models/parse.js";
import type {
	DeploymentRelease,
	ReleaseClaimEvidence,
} from "./_generated/cue/data_models/types.js";

export {
	checkDeploymentRelease,
	type ParsedDeploymentRelease,
	type ParsedReleaseDeclaration,
	type ParsedReleaseStop,
	parseDeploymentRelease,
	parseReleaseDeclaration,
	parseReleaseStop,
} from "./_generated/cue/data_models/parse.js";
export type {
	DeploymentRelease,
	ReleaseDeclaration,
	ReleaseStop,
} from "./_generated/cue/data_models/types.js";

const DAY_MS = 86_400_000;
const EVIDENCE_WINDOW_DAYS = 30;

type EvidenceKind = keyof DeploymentRelease["evidence"];

const EVIDENCE = {
	firstUse: "first use",
	offline: "offline use",
	costs: "costs",
	backup: "backup",
	recovery: "recovery",
	cleanup: "cleanup",
} as const satisfies Readonly<Record<EvidenceKind, string>>;

const STOPPED = {
	"cross-owner-exposure":
		"one owner's data may have been exposed to another owner",
	"unexpected-charge": "a charge did not match what the owner approved",
	operator: "an operator stopped it",
} as const satisfies Readonly<Record<ParsedReleaseStop["cause"], string>>;

export type ReleaseRefusalCode =
	| "record-missing"
	| "stopped"
	| "switched-off"
	| "target-missing"
	| "bundle-mismatch"
	| "image-not-pinned"
	| "provider-mismatch"
	| "model-sign-in-mismatch"
	| "decision-pending"
	| "decision-hold"
	| "decision-expired"
	| "not-invited"
	| "legal-pending"
	| "legal-declined"
	| "support-unavailable"
	| "evidence-missing"
	| "evidence-other-bundle"
	| "evidence-expired"
	| "limit-reached";

export interface ReleaseRefusal {
	readonly code: ReleaseRefusalCode;
	readonly message: string;
}

export interface ReleaseRequest {
	readonly bundle: string;
	readonly pinned: boolean;
	readonly providers: readonly string[];
	readonly modelSignIn: string | undefined;
	readonly tenant: string;
}

export interface ReleaseState {
	readonly record: ParsedDeploymentRelease | undefined;
	readonly stop?: ParsedReleaseStop | undefined;
	readonly activeInstalls: number;
	readonly nowMs: number;
}

export type ReleaseVerdict =
	| { readonly admitted: true }
	| {
			readonly admitted: false;
			readonly refusals: readonly [ReleaseRefusal, ...ReleaseRefusal[]];
	  };

function startOf(date: string): number {
	const start = Date.parse(date);
	return Number.isFinite(start) &&
		new Date(start).toISOString().slice(0, 10) === date
		? start
		: Number.NaN;
}

function covers(from: string, until: string, nowMs: number): boolean {
	return startOf(from) <= nowMs && nowMs < startOf(until);
}

function refusal(code: ReleaseRefusalCode, message: string): ReleaseRefusal {
	return { code, message };
}

export function releaseCapacity({
	stage,
}: Pick<DeploymentRelease, "stage">): number {
	return stage.name === "closed" ? 0 : stage.maxInstalls;
}

function stopRefusals({ record, stop }: ReleaseState): ReleaseRefusal[] {
	return stop && stop.version >= (record?.version ?? 0)
		? [
				refusal(
					"stopped",
					`New deployments are stopped because ${STOPPED[stop.cause]}.`,
				),
			]
		: [];
}

function targetRefusals(
	{ target }: ParsedDeploymentRelease,
	request: ReleaseRequest | undefined,
): ReleaseRefusal[] {
	if (!target)
		return [
			refusal(
				"target-missing",
				"No verified bundle, provider and model sign-in path are recorded.",
			),
		];
	if (!request) return [];
	const refusals: ReleaseRefusal[] = [];
	if (request.bundle !== target.bundle)
		refusals.push(
			refusal("bundle-mismatch", "This bundle is not the verified bundle."),
		);
	if (!request.pinned)
		refusals.push(
			refusal(
				"image-not-pinned",
				"An image in this bundle is not pinned to a digest, so it can change after the check.",
			),
		);
	if (
		request.providers.length === 0 ||
		request.providers.some((provider) => provider !== target.provider)
	)
		refusals.push(
			refusal(
				"provider-mismatch",
				`Only the provider ${target.provider} is verified.`,
			),
		);
	if (request.modelSignIn !== target.modelSignIn)
		refusals.push(
			refusal(
				"model-sign-in-mismatch",
				`Only the model sign-in path ${target.modelSignIn} is verified.`,
			),
		);
	return refusals;
}

function decisionRefusals(
	{ decision }: ParsedDeploymentRelease,
	tenant: string | undefined,
	nowMs: number,
): ReleaseRefusal[] {
	if (decision.state === "pending")
		return [
			refusal("decision-pending", "The owner has not decided on the release."),
		];
	if (decision.state === "hold")
		return [refusal("decision-hold", "The owner put the release on hold.")];
	if (!covers(decision.decidedOn, decision.retestOn, nowMs))
		return [
			refusal(
				"decision-expired",
				`The release decision is only valid from ${decision.decidedOn} until its retest on ${decision.retestOn}.`,
			),
		];
	return decision.state === "restricted-pilot" &&
		(tenant === undefined || !decision.tenants.includes(tenant))
		? [refusal("not-invited", "The pilot is open to invited accounts only.")]
		: [];
}

function legalRefusals({ legal }: ParsedDeploymentRelease): ReleaseRefusal[] {
	switch (legal.state) {
		case "approved":
			return [];
		case "declined":
			return [refusal("legal-declined", "Legal review declined the release.")];
		case "pending":
			return [refusal("legal-pending", "Legal review is pending.")];
	}
}

function supportRefusals(
	{ support }: ParsedDeploymentRelease,
	nowMs: number,
): ReleaseRefusal[] {
	return support.state === "staffed" && nowMs < startOf(support.until)
		? []
		: [refusal("support-unavailable", "No support cover is available.")];
}

function evidenceRefusal(
	kind: EvidenceKind,
	evidence: ReleaseClaimEvidence,
	bundle: string | undefined,
	nowMs: number,
): ReleaseRefusal | undefined {
	const name = EVIDENCE[kind];
	if (evidence.state === "withdrawn") return undefined;
	if (evidence.state === "missing")
		return refusal("evidence-missing", `Evidence for ${name} is missing.`);
	if (evidence.bundle !== bundle)
		return refusal(
			"evidence-other-bundle",
			`Evidence for ${name} belongs to a different bundle.`,
		);
	return covers(evidence.checkedOn, evidence.expiresOn, nowMs) &&
		nowMs < startOf(evidence.checkedOn) + EVIDENCE_WINDOW_DAYS * DAY_MS
		? undefined
		: refusal("evidence-expired", `Evidence for ${name} is not current.`);
}

export function evaluateDeploymentRelease(
	state: ReleaseState,
	request?: ReleaseRequest,
): ReleaseVerdict {
	const { record, activeInstalls, nowMs } = state;
	const refusals = stopRefusals(state);
	if (record) {
		if (record.switch === "off")
			refusals.push(
				refusal("switched-off", "New deployments are switched off."),
			);
		refusals.push(
			...targetRefusals(record, request),
			...decisionRefusals(record, request?.tenant, nowMs),
			...legalRefusals(record),
			...supportRefusals(record, nowMs),
		);
		const trial =
			record.stage.name === "internal" &&
			record.decision.state === "restricted-pilot";
		for (const kind of Object.keys(EVIDENCE) as EvidenceKind[]) {
			if (trial && record.evidence[kind].state === "missing") continue;
			const refused = evidenceRefusal(
				kind,
				record.evidence[kind],
				record.target?.bundle,
				nowMs,
			);
			if (refused) refusals.push(refused);
		}
		const capacity = releaseCapacity(record);
		if (activeInstalls >= capacity)
			refusals.push(
				refusal(
					"limit-reached",
					`The ${record.stage.name} stage allows ${capacity} active installs and has ${activeInstalls}.`,
				),
			);
	} else
		refusals.push(
			refusal("record-missing", "This host has no release record for it."),
		);
	const [first, ...rest] = refusals;
	return first
		? { admitted: false, refusals: [first, ...rest] }
		: { admitted: true };
}
