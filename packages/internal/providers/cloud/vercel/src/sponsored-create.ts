import {
	type AnonymousAdmission,
	type AnonymousPolicy,
	type AnonymousRequest,
	type AnonymousUsage,
	admitAnonymousDeployment,
	type Instant,
} from "@hobo/claims";
import { redactProviderText, VercelProviderError } from "./provider-errors.js";
import { VERCEL_PROVIDER_ID } from "./sponsored-transfer.js";

export class SponsorAdmission {
	readonly #idempotencyKey: string;

	constructor(
		idempotencyKey: string,
		readonly reservedMinorUnits: number,
	) {
		this.#idempotencyKey = idempotencyKey;
	}

	covers(idempotencyKey: string): boolean {
		return this.#idempotencyKey === idempotencyKey;
	}
}

export interface SponsorLedger {
	reserve(
		hold: {
			readonly sponsorAccountId: string;
			readonly sessionId: string;
			readonly riskBucketId: string;
			readonly idempotencyKey: string;
			readonly costMinorUnits: number;
		},
		decide: (usage: AnonymousUsage) => AnonymousAdmission,
	): Promise<void>;
}

export interface SponsoredDeploymentRequest {
	readonly projectName: string;
	readonly sponsorAccountId: string;
	readonly idempotencyKey: string;
}

export interface SponsoredDeployment {
	readonly projectId: string;
	readonly deploymentId: string;
	readonly primaryUrl: string;
}

export interface SponsoredDeploymentPort {
	createSponsoredDeployment(
		input: SponsoredDeploymentRequest & {
			readonly admission: SponsorAdmission;
		},
	): Promise<SponsoredDeployment>;
}

export interface SponsoredCreateInput extends SponsoredDeploymentRequest {
	readonly sessionId: string;
	readonly riskBucketId: string;
	readonly policy: AnonymousPolicy;
	readonly ledger: SponsorLedger;
	readonly workload: Omit<
		AnonymousRequest,
		"bootstrapClass" | "providerIds" | "pollAtMs"
	>;
	readonly nowMs: Instant;
}

const POLICY_LIMITS = [
	"maxDeploymentsPerSession",
	"maxDeploymentsPerRiskBucketPerWindow",
	"riskBucketWindowMs",
	"maxConcurrentProvisioning",
	"maxConcurrentClaims",
	"maxResourcesPerSponsorAccount",
	"maxLeaseTtlMs",
	"maxRollbackWindowMs",
	"maxSourceBytes",
	"maxFileCount",
	"maxSingleFileBytes",
	"sponsorBudgetMinorUnits",
	"minPollIntervalMs",
] as const satisfies readonly (keyof AnonymousPolicy)[];

const USAGE_COUNTS = [
	"sessionDeployments",
	"riskBucketDeployments",
	"riskBucketWindowStartMs",
	"concurrentProvisioning",
	"concurrentClaims",
	"sponsorResourceCount",
	"sponsorSpentMinorUnits",
] as const satisfies readonly (keyof AnonymousUsage)[];

function isAmount(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

function budgetUnavailable(): VercelProviderError {
	return new VercelProviderError(
		"SPONSOR_BUDGET_UNAVAILABLE",
		"nothing was created: the sponsor ledger could not be read",
		{ retryable: true },
	);
}

function unusableInput(field: string): VercelProviderError {
	return new VercelProviderError(
		"SPONSOR_ADMISSION_REFUSED",
		`nothing was created: ${field} is missing or unusable`,
		{ detail: { field } },
	);
}

function unusableField(input: SponsoredCreateInput): string | undefined {
	const { policy, workload, nowMs } = input;
	const identity = {
		projectName: input.projectName,
		sponsorAccountId: input.sponsorAccountId,
		sessionId: input.sessionId,
		riskBucketId: input.riskBucketId,
		idempotencyKey: input.idempotencyKey,
	};
	const blank = Object.entries(identity).find(([, value]) => !value?.trim());
	if (blank !== undefined) return blank[0];
	if (!isAmount(nowMs)) return "nowMs";
	const cost = workload.estimatedSponsorCostMinorUnits;
	if (!isAmount(cost) || cost === 0) return "estimatedSponsorCostMinorUnits";
	const limit = POLICY_LIMITS.find((name) => !isAmount(policy[name]));
	return limit === undefined ? undefined : `policy.${limit}`;
}

function admissionRefused(
	admission: Extract<AnonymousAdmission, { ok: false }>,
): VercelProviderError {
	const overBudget = admission.refusals.some(
		(refusal) => refusal.code === "SPONSOR_BUDGET_EXCEEDED",
	);
	const reasons = admission.refusals.map((refusal) => refusal.detail);
	return new VercelProviderError(
		overBudget ? "SPONSOR_BUDGET_EXCEEDED" : "SPONSOR_ADMISSION_REFUSED",
		`nothing was created: ${redactProviderText(reasons.join("; "), 512)}`,
	);
}

export async function createSponsoredDeployment(
	port: SponsoredDeploymentPort,
	input: SponsoredCreateInput,
): Promise<SponsoredDeployment> {
	const field = unusableField(input);
	if (field !== undefined) throw unusableInput(field);
	const { policy, ledger, workload, nowMs } = input;
	const { projectName, sponsorAccountId, idempotencyKey } = input;
	const { sessionId, riskBucketId } = input;
	const costMinorUnits = workload.estimatedSponsorCostMinorUnits;

	const decisions: AnonymousAdmission[] = [];
	try {
		await ledger.reserve(
			{
				sponsorAccountId,
				sessionId,
				riskBucketId,
				idempotencyKey,
				costMinorUnits,
			},
			(usage) => {
				decisions.length = 0;
				if (!USAGE_COUNTS.every((count) => isAmount(usage[count])))
					throw budgetUnavailable();
				const admission = admitAnonymousDeployment({
					policy,
					usage,
					request: {
						...workload,
						bootstrapClass: "sponsor",
						providerIds: [VERCEL_PROVIDER_ID],
					},
					nowMs,
				});
				decisions.push(admission);
				return admission;
			},
		);
	} catch {
		throw budgetUnavailable();
	}
	const admission = decisions.at(-1);
	if (admission === undefined) throw budgetUnavailable();
	if (!admission.ok) throw admissionRefused(admission);
	return port.createSponsoredDeployment({
		projectName,
		sponsorAccountId,
		idempotencyKey,
		admission: new SponsorAdmission(idempotencyKey, costMinorUnits),
	});
}
