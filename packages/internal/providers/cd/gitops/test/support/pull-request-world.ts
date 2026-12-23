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
const FLOW = "pull request flow";
const BRANCH = "hobo/promote/camp-camp-prod/set-set-1";
const MAIN = "GET /repos/acme/gitops/git/ref/heads/main";
const HEAD = `GET /repos/acme/gitops/git/ref/heads/${BRANCH}`;
const FIND = `GET /repos/acme/gitops/pulls?${new URLSearchParams({ head: `acme:${BRANCH}`, base: "main", state: "all" })}`;
const PULL_REQUEST = "GET /repos/acme/gitops/pulls/1";
const PROD_APPS =
	"GET /api/v1/applications?selector=app.kubernetes.io%2Fpart-of%3Dcheckout%2Cenv%3Dprod&appNamespace=argocd";

type Answers = PactLifecycle["answers"][string];

function lifecycle(
	initial: string,
	answers: PactLifecycle["answers"],
	transitions: PactLifecycle["transitions"] = {},
): PactLifecycle {
	return { initial, created: initial, creates: [], answers, transitions };
}

const pull = (state: string): Answers => ({
	[FIND]: `${FLOW}: find ${state} pull request 1 for ${BRANCH}`,
	[PULL_REQUEST]: `${FLOW}: observe pull request 1 from ${BRANCH} ${state}`,
});
const apps = (status: string, revision: string): Answers => ({
	[PROD_APPS]: `${FLOW}: list the checkout prod applications by selector: checkout-prod-us ${status} at ${revision}`,
});
const MERGED = {
	[MAIN]: `${FLOW}: read main at sha-merge-2`,
	...pull("merged as sha-merge-2"),
};

const PHASES = {
	unpublished: {
		github: lifecycle(
			"unpublished",
			{
				unpublished: {
					[MAIN]: `${FLOW}: read main at sha-init-0`,
					[HEAD]: `${FLOW}: ${BRANCH} does not exist`,
					[FIND]: `${FLOW}: find no pull request for ${BRANCH}`,
				},
				proposed: {
					[HEAD]: `${FLOW}: read ${BRANCH} at sha-commit-1`,
					...pull("open"),
				},
			},
			{ "POST /repos/acme/gitops/pulls": "proposed" },
		),
		argo: undefined,
	},
	interrupted: {
		github: lifecycle("interrupted", {
			interrupted: {
				[MAIN]: `${FLOW}: read main at sha-init-0`,
				[HEAD]: `${FLOW}: read ${BRANCH} at sha-commit-1`,
				[FIND]: `${FLOW}: find no pull request for ${BRANCH}`,
			},
		}),
		argo: undefined,
	},
	closed: {
		github: lifecycle("closed", { closed: pull("closed") }),
		argo: undefined,
	},
	merged: {
		github: lifecycle("merged", { merged: MERGED }),
		argo: lifecycle(
			"behind",
			{
				behind: apps("OutOfSync and Progressing", "sha-init-0"),
				synced: apps("Synced and Healthy", "sha-merge-2"),
			},
			{ "POST /api/v1/applications/checkout-prod-us/sync": "synced" },
		),
	},
} satisfies Readonly<
	Record<string, { github: PactLifecycle; argo: PactLifecycle | undefined }>
>;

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

export function pullRequestWorld(initial: keyof typeof PHASES) {
	const calls: TransportRequest[] = [];
	const at = (phase: keyof typeof PHASES) => ({
		github: hostWorld(GITHUB_PACT, PHASES[phase].github),
		argo: hostWorld(ARGOCD_PACT, PHASES[phase].argo),
	});
	let worlds = at(initial);
	const http: HttpTransport = async (request) => {
		calls.push(request);
		return new URL(request.url).hostname === "api.github.com"
			? worlds.github.transport(request)
			: worlds.argo.transport(request);
	};
	return {
		http,
		calls,
		enter: (phase: keyof typeof PHASES) => {
			worlds = at(phase);
		},
	};
}

export function verifyWorldsHonouredPacts(): void {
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
