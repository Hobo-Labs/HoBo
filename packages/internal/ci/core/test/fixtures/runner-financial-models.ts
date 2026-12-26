import type {
	RunnerFinancialModel,
	RunnerOfferCatalog,
	RunnerOfferIdentity,
} from "../../src/runner-routing/index.js";

const OBSERVED_AT = "2026-11-09T00:00:00Z";
const VALID_UNTIL = "2027-02-09T00:00:00Z";

const SANDBOXES_OBSERVED_AT = "2026-11-10T00:00:00Z";

function evidence(
	source: string,
	note: string,
	derived = false,
	observedAt = OBSERVED_AT,
): RunnerFinancialModel["evidence"] {
	return {
		source,
		observedAt,
		validUntil: VALID_UNTIL,
		derived,
		note,
	};
}

const HOSTED_VM = {
	privateRepositories: true,
	docker: true,
	isolated: true,
} as const;

export const RUNNER_FINANCIAL_MODELS = [
	{
		id: "hobo-box",
		provider: "hobo-box-worker",
		displayName: "HoBo box worker",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		evidence: evidence(
			"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/ci/core/RUNNER-QUEUE.md",
			"Operator-owned host; a job adds no marginal charge. Slots come from the committed `runnerRouting.box.slots` in `.hobo/ci.json`, not from this model.",
		),
	},
	{
		id: "agent-box",
		provider: "local",
		displayName: "Box of the agent that opened the pull request",
		binding: "label",

		runsOn: "hobo-local-host",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			privateRepositories: true,
			organizationOnly: false,
			docker: false,
			forkPullRequests: false,
			isolated: false,
		},
		evidence: evidence(
			"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/providers/ci/gh-actions/README.md",
			"The agent's session already pays for the machine; a job adds no marginal charge. One job at a time.",
		),
		concurrency: 1,
	},
	{
		id: "arc-remote",
		provider: "kubernetes",
		displayName: "Remote actions-runner-controller scale set",
		binding: "label",

		runsOn: "hobo-arc",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: false,
			isolated: false,
		},
		evidence: evidence(
			"https://docs.github.com/en/actions/tutorials/use-actions-runner-controller/deploy-runner-scale-sets",
			"Operator-owned cluster; a job adds no marginal charge. Concurrency is the scale set's maxRunners, authored in policy.",
		),
	},
	{
		id: "boat-sandbox",
		provider: "boat",
		displayName: "Boat sandbox (API)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.0006",
		billing: "per-second",
		monthlyFeeUsd: "20.00",
		concurrency: 100,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		evidence: evidence(
			"https://docs.boat.dev/pricing.md",
			"Same machine and rate as the CI runner, started through POST /api/v1/sandboxes. 12 starts a minute, 200 a day on the $20 plan.",
			true,
		),
	},
	{
		id: "jog-4vcpu",
		provider: "jog",
		displayName: "Jog runner",
		binding: "label",

		runsOn: "jog-4vcpu",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0.0024",
		billing: "per-second",
		monthlyFreeMinutes: "2500",
		eligibility: {
			publicRepositories: "no",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: false,
		},
		evidence: evidence(
			"https://usejog.com/docs/runners/",
			"$0.0024 a minute is printed. The 5,000 free minutes are counted at 2 vCPU and a 4 vCPU minute counts twice, so 2,500 here.",
			true,
		),
	},
	{
		id: "e2b-hobby-4vcpu",
		provider: "e2b",
		displayName: "E2B sandbox (Hobby)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00552",
		billing: "per-second",
		concurrency: 10,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			architectures: ["x64"],
			maxRuntimeMinutes: 60,
			maxMachine: { vcpus: 8, memoryGb: 8 },
			customImage: true,
			outboundInternet: true,
			egressControl: true,
			selfHostable: true,
			source: "https://docs.e2b.dev/billing.md",
		},
		evidence: evidence(
			"https://e2b.dev/pricing",
			"Printed per second: $0.000014 a vCPU and $0.0000045 a GiB. (4 x 0.000014 + 8 x 0.0000045) x 60 = 0.00552. Hobby: no fee, 10 sandboxes at once, one hour a sandbox. The $100 credit is one-time, so it is not an included allowance here. The pricing page lists custom CPU and RAM under Pro only while the billing page gives Hobby an 8 vCPU ceiling, so this size on Hobby is unconfirmed. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "blacksmith-4vcpu",
		provider: "blacksmith",
		displayName: "Blacksmith runner",
		binding: "label",

		runsOn: "blacksmith-4vcpu-ubuntu-2404",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0.008",
		billing: "per-second",
		monthlyFreeMinutes: "1500",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: true,
			forkPullRequests: false,
		},
		evidence: evidence(
			"https://www.blacksmith.sh/pricing",
			"$0.004 a minute is printed for 2 vCPU and the rate scales with vCPU, so 0.008 here. The 3,000 free minutes are counted at 2 vCPU, so 1,500 here.",
			true,
		),
	},
	{
		id: "depot-4vcpu",
		provider: "depot",
		displayName: "Depot runner",
		binding: "label",

		runsOn: "depot-ubuntu-24.04-4",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0.012",
		billing: "per-second",
		monthlyFeeUsd: "20.00",
		monthlyFreeMinutes: "1000",
		eligibility: {
			publicRepositories: "opt-in",
			accessPolicy: {
				organizationOnly: true,
				group: "effective",
				publicAccess: "group",
			},
			...HOSTED_VM,
			organizationOnly: true,
			forkPullRequests: false,
		},
		evidence: evidence(
			"https://depot.dev/docs/github-actions/runner-types",
			"$0.012 a minute is printed for depot-ubuntu-24.04-4. The $20 plan includes 2,000 minutes counted at 2 vCPU with a 2x multiplier for this size, so 1,000 here.",
		),
	},
	{
		id: "github-hosted-public",
		provider: "github",
		displayName: "GitHub-hosted runner (public repository)",
		binding: "label",

		runsOn: "ubuntu-24.04",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0",
		billing: "per-minute-ceil",
		concurrency: 20,
		eligibility: {
			publicRepositories: "yes",
			privateRepositories: false,
			organizationOnly: false,
			docker: true,
			forkPullRequests: true,
			isolated: true,
		},
		evidence: evidence(
			"https://docs.github.com/en/actions/reference/runners/github-hosted-runners",
			'"Use of the standard GitHub-hosted runners is free and unlimited on public repositories." 20 jobs at once on the Free plan, 40 on Pro, 60 on Team.',
		),
	},
	{
		id: "github-hosted-private",
		provider: "github",
		displayName: "GitHub-hosted runner (private repository)",
		binding: "label",

		runsOn: "ubuntu-24.04",
		machine: { vcpus: 2, memoryGb: 8 },
		usdPerMinute: "0.006",
		billing: "per-minute-ceil",
		concurrency: 20,
		eligibility: {
			publicRepositories: "no",
			privateRepositories: true,
			organizationOnly: false,
			docker: true,
			forkPullRequests: true,
			isolated: true,
		},
		evidence: evidence(
			"https://docs.github.com/en/billing/reference/actions-runner-pricing",
			"$0.006 a minute for the 2-core Linux runner, each job rounded up to the minute. Included plan minutes are an account fact and are supplied as allowance state, not here.",
		),
	},
] as const satisfies readonly RunnerFinancialModel[];

export type RunnerModelId = (typeof RUNNER_FINANCIAL_MODELS)[number]["id"];

export function runnerFinancialModel(
	id: string,
): RunnerFinancialModel | undefined {
	return RUNNER_FINANCIAL_MODELS.find((model) => model.id === id);
}

export function runnerModelForOffer(
	offer: RunnerOfferIdentity,
): RunnerFinancialModel | undefined {
	if (
		offer.provider === "hobo-box-worker" &&
		offer.backend === "isolated-container"
	)
		return RUNNER_FINANCIAL_MODELS.find((model) => model.id === "hobo-box");
	if (offer.backend !== "gh-actions") return undefined;
	return RUNNER_FINANCIAL_MODELS.find(
		(model) =>
			model.provider === offer.provider &&
			model.binding === "label" &&
			model.runsOn === offer.runsOn,
	);
}

export const runnerOfferCatalog: RunnerOfferCatalog = {
	models: RUNNER_FINANCIAL_MODELS,
	modelForOffer: runnerModelForOffer,
};
