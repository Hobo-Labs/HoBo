import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";

interface RecordedQuery {
	readonly interactions: readonly {
		readonly request: { readonly query?: string };
	}[];
}

export function loadGitopsPact(name: string): PactDocument {
	const file = fileURLToPath(
		new URL(`../../contracts/pacts/${name}.pact.json`, import.meta.url),
	);
	const text = readFileSync(file, "utf8");
	const recorded: RecordedQuery = JSON.parse(text);
	const document = parsePactDocument(JSON.parse(text), file);
	return {
		...document,
		interactions: document.interactions.map((interaction, index) => {
			const query = recorded.interactions[index]?.request.query;
			return query === undefined
				? interaction
				: {
						...interaction,
						request: {
							...interaction.request,
							path: `${interaction.request.path}?${query}`,
						},
					};
		}),
	};
}

const GITHUB_PACT = loadGitopsPact("cd_gitops_pull_flow_github");
const ARGOCD_PACT = loadGitopsPact("cd_gitops_pull_flow_argocd");

const MAIN = "GET /repos/acme/gitops/git/ref/heads/main";
const MOVE_MAIN = "PATCH /repos/acme/gitops/git/refs/heads/main";
const INIT_TREE = "GET /repos/acme/gitops/git/commits/sha-init-0";
const PULL_REQUEST = "GET /repos/acme/gitops/pulls/1";
const PROD_APPS =
	"GET /api/v1/applications?selector=app.kubernetes.io%2Fpart-of%3Dcheckout%2Cenv%3Dprod&appNamespace=argocd";
const application = (name: string) =>
	`GET /api/v1/applications/${name}?appNamespace=argocd`;
const sync = (name: string) => `POST /api/v1/applications/${name}/sync`;

type Answers = PactLifecycle["answers"][string];

function lifecycle(
	initial: string,
	answers: PactLifecycle["answers"],
	transitions: PactLifecycle["transitions"] = {},
	everyState: Answers = {},
): PactLifecycle {
	const states = new Set([
		initial,
		...Object.keys(answers),
		...Object.values(transitions),
	]);
	return {
		initial,
		created: initial,
		creates: [],
		answers: Object.fromEntries(
			[...states].map((state) => [state, { ...everyState, ...answers[state] }]),
		),
		transitions,
	};
}

interface HostPhases {
	readonly github?: PactLifecycle;
	readonly argo?: PactLifecycle;
}

const DIRECT = "direct PR flow";
const RELEASE = "CdRelease promotion";
const ROLLBACK = "closed PR and degraded rollback";

const initTreeOf = (flow: string) => ({
	[INIT_TREE]: `${flow}: read the tree of sha-init-0`,
});
const prodAppsAt = (flow: string, status: string, revision: string) => ({
	[PROD_APPS]: `${flow}: list the checkout prod applications by selector: checkout-prod-us ${status} at ${revision}`,
});

const DIRECT_PHASES = {
	opened: {
		github: lifecycle(
			"opened",
			{
				opened: {
					[MAIN]: `${DIRECT}: read main at sha-init-0`,
					[PULL_REQUEST]: `${DIRECT}: observe pull request 1 from hobo/promote/stage-prod/run-run-pr-direct-1 open`,
				},
			},
			{},
			initTreeOf(DIRECT),
		),
	},
	merged: {
		github: lifecycle("merged", {
			merged: {
				[MAIN]: `${DIRECT}: read main at sha-merge-2`,
				[PULL_REQUEST]: `${DIRECT}: observe pull request 1 from hobo/promote/stage-prod/run-run-pr-direct-1 merged as sha-merge-2`,
			},
		}),
	},
	converging: {
		argo: lifecycle("converging", {
			converging: prodAppsAt(DIRECT, "OutOfSync and Progressing", "sha-init-0"),
		}),
	},
	converged: {
		argo: lifecycle(
			"healthy",
			{
				healthy: prodAppsAt(DIRECT, "Synced and Healthy", "sha-init-0"),
				synced: prodAppsAt(DIRECT, "Synced and Healthy", "sha-merge-2"),
			},
			{ [sync("checkout-prod-us")]: "synced" },
		),
	},
} satisfies Readonly<Record<string, HostPhases>>;

const devApp = (revision: string) => ({
	[application("hobo-camp-dev")]:
		`${RELEASE}: observe hobo-camp-dev Synced and Healthy at ${revision}`,
});

const RELEASE_PHASES = {
	promoting: {
		github: lifecycle(
			"main-at-init",
			{
				"main-at-init": { [MAIN]: `${RELEASE}: read main at sha-init-0` },
				"main-at-dev": { [MAIN]: `${RELEASE}: read main at sha-commit-1` },
			},
			{ [MOVE_MAIN]: "main-at-dev" },
			initTreeOf(RELEASE),
		),
		argo: lifecycle(
			"healthy",
			{
				healthy: {
					...devApp("sha-init-0"),
					...prodAppsAt(RELEASE, "Synced and Healthy", "sha-init-0"),
				},
				"dev-synced": {
					...devApp("sha-commit-1"),
					...prodAppsAt(RELEASE, "Synced and Healthy", "sha-init-0"),
				},
				"prod-synced": {
					...devApp("sha-commit-1"),
					...prodAppsAt(RELEASE, "Synced and Healthy", "sha-merge-3"),
				},
			},
			{
				[sync("hobo-camp-dev")]: "dev-synced",
				[sync("checkout-prod-us")]: "prod-synced",
			},
		),
	},
	merged: {
		github: lifecycle("merged", {
			merged: {
				[MAIN]: `${RELEASE}: read main at sha-commit-1`,
				[PULL_REQUEST]: `${RELEASE}: observe pull request 1 from hobo/promote/stage-prod/run-run-prod-1 merged as sha-merge-3`,
			},
		}),
	},
} satisfies Readonly<Record<string, HostPhases>>;

const prodApp = (status: string, revision: string) => ({
	[application("checkout-prod-us")]:
		`${ROLLBACK}: observe checkout-prod-us Synced and ${status} at ${revision}`,
});

const ROLLBACK_PHASES = {
	opened: {
		github: lifecycle(
			"main-at-init",
			{ "main-at-init": { [MAIN]: `${ROLLBACK}: read main at sha-init-0` } },
			{},
			initTreeOf(ROLLBACK),
		),
		argo: lifecycle(
			"healthy",
			{
				healthy: prodApp("Healthy", "sha-init-0"),
				"synced-good": prodApp("Healthy", "sha-commit-2"),
			},
			{ [sync("checkout-prod-us")]: "synced-good" },
		),
	},
	closed: {
		github: lifecycle(
			"main-at-init",
			{
				"main-at-init": { [MAIN]: `${ROLLBACK}: read main at sha-init-0` },
				"main-at-good": { [MAIN]: `${ROLLBACK}: read main at sha-commit-2` },
			},
			{ [MOVE_MAIN]: "main-at-good" },
			{
				...initTreeOf(ROLLBACK),
				[PULL_REQUEST]: `${ROLLBACK}: observe pull request 1 from hobo/promote/stage-prod-pr/run-run-closed-pr closed`,
			},
		),
	},
	degraded: {
		github: lifecycle(
			"main-at-good",
			{
				"main-at-good": { [MAIN]: `${ROLLBACK}: read main at sha-commit-2` },
				"main-at-bad": { [MAIN]: `${ROLLBACK}: read main at sha-commit-3` },
			},
			{ [MOVE_MAIN]: "main-at-bad" },
		),
		argo: lifecycle(
			"degraded",
			{
				degraded: prodApp("Degraded", "sha-init-0"),
				"synced-bad": prodApp("Degraded", "sha-commit-3"),
			},
			{ [sync("checkout-prod-us")]: "synced-bad" },
		),
	},
} satisfies Readonly<Record<string, HostPhases>>;

const PULL_FLOWS = {
	direct: DIRECT_PHASES,
	release: RELEASE_PHASES,
	rollback: ROLLBACK_PHASES,
};

type PullFlow = keyof typeof PULL_FLOWS;
type PhaseOf<F extends PullFlow> = keyof (typeof PULL_FLOWS)[F] & string;

export interface PullFlowWorld<F extends PullFlow> {
	readonly http: HttpTransport;
	readonly calls: readonly TransportRequest[];
	readonly enter: (phase: PhaseOf<F>) => void;
	readonly phase: () => PhaseOf<F>;
}

const opened: PactWorld[] = [];

function hostWorld(
	pact: PactDocument,
	phase: PactLifecycle | undefined,
): PactWorld {
	const world = pactBackedTransport(
		pact,
		phase === undefined ? {} : { lifecycle: phase },
	);
	opened.push(world);
	return world;
}

export function pullFlowWorld<F extends PullFlow>(
	flow: F,
	initial: PhaseOf<F>,
): PullFlowWorld<F> {
	const phases: Readonly<Record<string, HostPhases>> = PULL_FLOWS[flow];
	const calls: TransportRequest[] = [];
	let current = initial;
	let github = hostWorld(GITHUB_PACT, phases[initial]?.github);
	let argo = hostWorld(ARGOCD_PACT, phases[initial]?.argo);
	return {
		http: async (request) => {
			calls.push(request);
			const host = new URL(request.url).hostname;
			return host === "api.github.com"
				? github.transport(request)
				: argo.transport(request);
		},
		calls,
		enter: (phase) => {
			current = phase;
			const next = phases[phase];
			if (next?.github) github = hostWorld(GITHUB_PACT, next.github);
			if (next?.argo) argo = hostWorld(ARGOCD_PACT, next.argo);
		},
		phase: () => current,
	};
}

export function idlePullFlowTransport(): HttpTransport {
	const github = hostWorld(GITHUB_PACT, undefined);
	const argo = hostWorld(ARGOCD_PACT, undefined);
	return async (request) =>
		new URL(request.url).hostname === "api.github.com"
			? github.transport(request)
			: argo.transport(request);
}

export function verifyPullFlowWorldsHonouredPacts(): void {
	for (const world of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
}

export function sentBodies(
	calls: readonly TransportRequest[],
	method: string,
	path: string,
): string[] {
	return calls
		.filter(
			(call) => call.method === method && new URL(call.url).pathname === path,
		)
		.map((call) => call.body ?? "");
}
