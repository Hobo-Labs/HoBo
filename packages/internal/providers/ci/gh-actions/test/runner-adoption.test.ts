import { readFileSync } from "node:fs";
import { create } from "@bufbuild/protobuf";
import {
	decideRunnerRoute,
	machineCandidate,
	NO_ROUTE_FACTS,
	RunnerRelayInputSchema,
	RunnerRouteRequestSchema,
} from "@hobo/ci-core";
import { InMemoryMachineRegistry } from "@hobo/ci-core/runner-order/testing";
import type { PactLifecycle, PactWorld } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	ADOPTED_RUNNER_SIGNER,
	adoptionLabel,
	adoptRunner,
	isAdoptionLabel,
	listAdoptableRunners,
	RunnerAdoptionError,
	type RunnerAdoptionGithub,
	releaseRunner,
	runnerAdopter,
} from "../src/runner-adoption.js";
import { DEFAULT_RUNNER_ORDER } from "../src/runner-order-catalog.js";
import { testRouteRequest } from "../src/runner-order-testing.js";
import {
	loadPackagePact,
	pactWorlds,
	requestLine,
} from "./support/pact-world.js";

const pact = loadPackagePact("github-runner-labels.pact.json");

const REPOSITORY = "GET /repos/octo/app";
const REPO_RUNNERS = "GET /repos/octo/app/actions/runners?per_page=100&page=1";
const ORG_RUNNERS = "GET /orgs/octo/actions/runners?per_page=100&page=1";
const GROUPS =
	"GET /orgs/octo/actions/runner-groups?visible_to_repository=app&per_page=100";
const ADOPT_11 = "POST /repos/octo/app/actions/runners/11/labels";
const ADOPT_21 = "POST /orgs/octo/actions/runners/21/labels";
const RELEASE_11 =
	"DELETE /repos/octo/app/actions/runners/11/labels/hobo-runner-f4c4d042";
const RELEASE_21 =
	"DELETE /orgs/octo/actions/runners/21/labels/hobo-runner-3e66ccd3";

type Answers = Readonly<Record<string, string>>;

function labelLifecycle(
	answers: Readonly<Record<string, Answers>> = {},
	transitions: Readonly<Record<string, string>> = {},
): PactLifecycle {
	return {
		initial: "start",
		created: "repo-adopted",
		creates: [ADOPT_11, ADOPT_21],
		identity: "client-supplied",
		answers: {
			"repo-adopted": {
				[REPO_RUNNERS]: "list the repository's runners, one adopted",
			},
			...answers,
		},
		transitions: {
			[ADOPT_11]: "repo-adopted",
			[RELEASE_11]: "start",
			...transitions,
		},
	};
}

const worlds = pactWorlds();
afterEach(() => worlds.assertHonoured());

function githubOver(world: PactWorld): RunnerAdoptionGithub {
	return {
		request: (method, path, body) =>
			world.fetchImpl(new URL(path, "https://api.github.com"), {
				method,
				...(body !== undefined && {
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			}),
	};
}

function openGithub(lifecycle: PactLifecycle = labelLifecycle()) {
	const world = worlds.open(pact, lifecycle);
	return {
		github: githubOver(world),
		requests: () => world.calls.map(requestLine),
		writes: () =>
			world.calls
				.filter((call) => call.method !== "GET")
				.map((call) => ({ line: requestLine(call), body: call.body })),
	};
}

function startingWith(answers: Answers): PactLifecycle {
	return labelLifecycle({ start: answers });
}

const adopter = { id: "42", login: "octocat" };
const adoptInput = (runnerId: number) => ({
	repository: "octo/app",
	runnerId,
	accountId: "acct-1",
	adopter,
	sharing: undefined,
	nowMs: 1_700_000_000_000,
});

describe("listAdoptableRunners", () => {
	it("offers the repository's runners and the organization runners its groups admit", async () => {
		const { github } = openGithub();
		const listing = await listAdoptableRunners(github, "octo/app");
		expect(listing.runners.map((runner) => runner.id)).toEqual([11, 21]);
		expect(listing.runners[0]).toMatchObject({
			scope: "repository",
			registeredOn: "octo/app",
			adoptedLabel: undefined,
		});
		expect(listing.runners[1]).toMatchObject({
			scope: "organization",
			registeredOn: "octo",
			groupId: 1,
		});
		expect(listing.leftOut.map((runner) => runner.id)).toEqual([22]);
		expect(listing.warnings).toEqual([]);
	});

	it("offers a public repository nothing", async () => {
		const { github, requests } = openGithub(
			startingWith({ [REPOSITORY]: "read a public repository" }),
		);
		await expect(
			listAdoptableRunners(github, "octo/app"),
		).rejects.toMatchObject({ problem: "public_repository" });
		expect(requests()).toEqual([REPOSITORY]);
	});

	it("reads no organization for a personal repository", async () => {
		const { github, requests } = openGithub(
			startingWith({ [REPOSITORY]: "read a repository a user owns" }),
		);
		const listing = await listAdoptableRunners(github, "octo/app");
		expect(listing.runners.map((runner) => runner.id)).toEqual([11]);
		expect(requests().some((line) => line.includes("/orgs/"))).toBe(false);
	});

	it("keeps the repository's runners with a warning when the organization cannot be read", async () => {
		const { github } = openGithub(
			startingWith({
				[GROUPS]:
					"list the runner groups without organization administrator access",
			}),
		);
		const listing = await listAdoptableRunners(github, "octo/app");
		expect(listing.runners.map((runner) => runner.id)).toEqual([11]);
		expect(listing.warnings[0]).toContain("organization administrator");
	});

	it("refuses a name that is not owner/name before asking GitHub", async () => {
		const { github, requests } = openGithub();
		await expect(
			listAdoptableRunners(github, "../octo"),
		).rejects.toBeInstanceOf(RunnerAdoptionError);
		expect(requests()).toEqual([]);
	});
});

describe("adoptRunner", () => {
	it("adds one hobo-runner label and returns a host-isolated one-slot advert", async () => {
		const { github, writes } = openGithub();
		const adoption = await adoptRunner(github, adoptInput(11));
		expect(adoption.changed).toBe(true);
		expect(isAdoptionLabel(adoption.label)).toBe(true);
		expect(adoption.label).toBe(adoptionLabel("repository", "octo/app", 11));
		expect(writes()).toEqual([
			{ line: ADOPT_11, body: { labels: [adoption.label] } },
		]);
		expect(adoption.advert).toMatchObject({
			id: "github-runner-11",
			accountId: "acct-1",
			name: "build-box",
			runsOn: adoption.label,
			os: "linux",
			arch: "x64",
			slots: 1,
			busy: 1,
			paused: false,
			sharing: "only_me",
			ownerId: "42",
			ownerLogin: "octocat",
			repository: "octo/app",
			lastSeenMs: 1_700_000_000_000,
			signerKeyId: ADOPTED_RUNNER_SIGNER,
			isolation: "host",
		});
		expect(adoption.advert.labels).toEqual([
			"self-hosted",
			"Linux",
			"X64",
			adoption.label,
		]);
		expect(Object.isFrozen(adoption.advert)).toBe(true);
	});

	it("is safe to repeat: a second adopt writes nothing and returns the same label", async () => {
		const { github, writes } = openGithub();
		const first = await adoptRunner(github, adoptInput(11));
		const written = writes();
		const second = await adoptRunner(github, adoptInput(11));
		expect(second.changed).toBe(false);
		expect(second.label).toBe(first.label);
		expect(writes()).toEqual(written);
	});

	it("adopts an organization runner through the organization's labels call", async () => {
		const { github, writes } = openGithub(
			startingWith({
				[ORG_RUNNERS]: "list the organization's runners, the macOS one offline",
			}),
		);
		const adoption = await adoptRunner(github, {
			...adoptInput(21),
			sharing: "anyone",
		});
		expect(writes().map((write) => write.line)).toEqual([ADOPT_21]);
		expect(adoption.advert).toMatchObject({
			os: "macos",
			arch: "arm64",
			busy: 0,
			sharing: "anyone",
			repository: "",
			lastSeenMs: 1,
		});
	});

	it("does not offer a runner whose group leaves the repository out", async () => {
		const { github, writes } = openGithub();
		await expect(adoptRunner(github, adoptInput(22))).rejects.toMatchObject({
			problem: "not_offered",
		});
		expect(writes()).toEqual([]);
	});

	it("refuses an unknown runner", async () => {
		const { github } = openGithub();
		await expect(adoptRunner(github, adoptInput(99))).rejects.toMatchObject({
			problem: "not_found",
		});
	});

	it("rejects an invalid advert before changing GitHub labels", async () => {
		const { github, writes } = openGithub();
		await expect(
			adoptRunner(github, { ...adoptInput(11), accountId: "" }),
		).rejects.toThrow();
		expect(writes()).toEqual([]);
	});

	it("rejects a runner at the label limit before changing GitHub labels", async () => {
		const { github, writes } = openGithub(
			startingWith({
				[REPO_RUNNERS]: "list the repository's runners, one at the label limit",
			}),
		);
		await expect(adoptRunner(github, adoptInput(11))).rejects.toMatchObject({
			problem: "unsupported_runner",
		});
		expect(writes()).toEqual([]);
	});

	it("never reuses another runner's adoption label", async () => {
		const otherLabel = adoptionLabel("organization", "octo", 21);
		const { github } = openGithub(
			startingWith({
				[REPO_RUNNERS]:
					"list the repository's runners, one carrying runner 21's adoption label",
			}),
		);
		const adoption = await adoptRunner(github, adoptInput(11));
		expect(adoption.changed).toBe(true);
		expect(adoption.label).toBe(adoptionLabel("repository", "octo/app", 11));
		expect(adoption.label).not.toBe(otherLabel);
	});

	it("refuses a derived label already present on another offered runner", async () => {
		const { github, writes } = openGithub(
			startingWith({
				[ORG_RUNNERS]:
					"list the organization's runners, the macOS one carrying runner 11's adoption label",
			}),
		);
		await expect(adoptRunner(github, adoptInput(11))).rejects.toMatchObject({
			problem: "unsupported_runner",
		});
		expect(writes()).toEqual([]);
	});

	it("refuses a runner it cannot advertise before writing a label", async () => {
		const { github, writes } = openGithub(
			startingWith({
				[REPO_RUNNERS]:
					"list the repository's runners, one without an architecture label",
			}),
		);
		await expect(adoptRunner(github, adoptInput(11))).rejects.toMatchObject({
			problem: "unsupported_runner",
		});
		expect(writes()).toEqual([]);
	});
});

describe("releaseRunner", () => {
	it("takes the hobo-runner label off and is safe to repeat", async () => {
		const { github, writes } = openGithub();
		const { label } = await adoptRunner(github, adoptInput(11));
		const released = await releaseRunner(github, {
			repository: "octo/app",
			runnerId: 11,
		});
		expect(released.removed).toEqual([label]);
		expect(released.runner.adoptedLabel).toBeUndefined();
		expect(released.runner.labels).toEqual(["self-hosted", "Linux", "X64"]);
		const again = await releaseRunner(github, {
			repository: "octo/app",
			runnerId: 11,
		});
		expect(again.removed).toEqual([]);
		expect(writes().map((write) => write.line)).toEqual([ADOPT_11, RELEASE_11]);
	});

	it("leaves another runner's unrelated adoption label alone", async () => {
		const otherLabel = adoptionLabel("organization", "octo", 21);
		const { github, writes } = openGithub(
			labelLifecycle({
				start: {
					[REPO_RUNNERS]:
						"list the repository's runners, one carrying runner 21's adoption label",
				},
				"repo-adopted": {
					[REPO_RUNNERS]:
						"list the repository's runners, one adopted and carrying runner 21's adoption label",
					[RELEASE_11]:
						"remove the adoption label from a repository runner that keeps runner 21's adoption label",
				},
			}),
		);
		const { label } = await adoptRunner(github, adoptInput(11));
		const released = await releaseRunner(github, {
			repository: "octo/app",
			runnerId: 11,
		});
		expect(released.removed).toEqual([label]);
		expect(released.runner.labels).toContain(otherLabel);
		expect(writes().map((write) => write.line)).toEqual([ADOPT_11, RELEASE_11]);
	});

	it("releases a runner whose group no longer admits the repository", async () => {
		const { github, writes } = openGithub(
			labelLifecycle(
				{
					"org-adopted-group-gone": {
						[ORG_RUNNERS]: "list the organization's runners, one adopted",
						[GROUPS]: "list the runner groups when none admits the repository",
					},
				},
				{ [ADOPT_21]: "org-adopted-group-gone", [RELEASE_21]: "start" },
			),
		);
		await adoptRunner(github, adoptInput(21));
		const released = await releaseRunner(github, {
			repository: "octo/app",
			runnerId: 21,
		});
		expect(released.removed).toHaveLength(1);
		expect(released.runner.labels.some(isAdoptionLabel)).toBe(false);
		expect(writes().map((write) => write.line)).toEqual([ADOPT_21, RELEASE_21]);
	});
});

describe("runnerAdopter", () => {
	it("reads the signed-in user as the owner", async () => {
		expect(await runnerAdopter(openGithub().github)).toEqual(adopter);
	});
});

describe("M10: an existing runner is adopted with no change on its machine", () => {
	it("routes the next relay job to the adopted runner's label", async () => {
		const { github } = openGithub();
		const { advert, label } = await adoptRunner(github, adoptInput(11));
		const registry = new InMemoryMachineRegistry();
		await registry.put(advert);
		const machines = (await registry.list("acct-1")).map((each) =>
			machineCandidate(each, { online: true, ownerCanRead: true }),
		);
		const request = create(RunnerRouteRequestSchema, {
			...testRouteRequest("octo/app"),
			inputs: [
				create(RunnerRelayInputSchema, { key: "machine", labels: [label] }),
			],
			actorId: "42",
			triggeringActorId: "42",
		});
		const free = machines.map((machine) => ({ ...machine, busy: 0 }));
		const decision = decideRunnerRoute(DEFAULT_RUNNER_ORDER, request, {
			...NO_ROUTE_FACTS,
			machines: free,
		});
		expect(decision.outcome).toBe("routed");
		expect(decision.runner).toBe(label);
		expect(decision.machineId).toBe("github-runner-11");
	});

	it("asks GitHub only for runner lists, groups and labels: nothing reaches the machine", async () => {
		const { github, requests } = openGithub(
			labelLifecycle(
				{
					both: {
						[REPO_RUNNERS]: "list the repository's runners, one adopted",
						[ORG_RUNNERS]: "list the organization's runners, one adopted",
					},
				},
				{ [ADOPT_21]: "both", [RELEASE_11]: "repo-released" },
			),
		);
		await listAdoptableRunners(github, "octo/app");
		await adoptRunner(github, adoptInput(11));
		await adoptRunner(github, adoptInput(21));
		await releaseRunner(github, { repository: "octo/app", runnerId: 11 });
		await runnerAdopter(github);
		expect(requests()).toContain(RELEASE_11);
		const allowed = [
			/^GET \/user$/u,
			/^GET \/repos\/octo\/app$/u,
			/^GET \/(?:repos\/octo\/app|orgs\/octo)\/actions\/runners\?per_page=100&page=\d+$/u,
			/^GET \/orgs\/octo\/actions\/runner-groups\?visible_to_repository=app&per_page=100$/u,
			/^POST \/(?:repos\/octo\/app|orgs\/octo)\/actions\/runners\/\d+\/labels$/u,
			/^DELETE \/(?:repos\/octo\/app|orgs\/octo)\/actions\/runners\/\d+\/labels\/hobo-runner-[0-9a-f]{8}$/u,
		];
		for (const line of requests())
			expect(
				allowed.some((pattern) => pattern.test(line)),
				line,
			).toBe(true);
	});

	it("imports nothing that could start a process or reach a machine", () => {
		const source = readFileSync(
			new URL("../src/runner-adoption.ts", import.meta.url),
			"utf8",
		);
		const imported = [...source.matchAll(/from "([^"]+)"/gu)].map(
			(match) => match[1],
		);
		expect(imported.sort()).toEqual([
			"@bufbuild/protobuf",
			"@hobo/ci-core",
			"node:crypto",
			"zod",
		]);
		expect(source).not.toMatch(
			/\bfetch\(|generate-jitconfig|registration-token|remove-token/u,
		);
	});
});
