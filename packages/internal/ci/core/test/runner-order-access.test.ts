import { describe, expect, it } from "vitest";
import { runnerAccessPolicies } from "../../../providers/ci/runner-catalog/src/access-policies.js";
import {
	evaluateRunnerAccess,
	RUNNER_ACCESS_MAX_AGE_MS,
	type RunnerAccessObservation,
	RunnerAccessObservationsSchema,
	type RunnerAccessRequest,
} from "../src/runner-order/index.js";

const nowMs = Date.parse("2026-12-14T12:00:00Z");
const job: RunnerAccessRequest = {
	provider: "jog",
	label: "jog-4vcpu",
	repository: "acme/app",
	visibility: "public",
	event: "pull_request",
	fork: false,
	runId: "71",
	attempt: 2,
};
const group = {
	repositories: "all",
	workflows: "all",
	allowPublic: true,
} as const;
const run = {
	event: "pull_request",
	runId: "71",
	attempt: 2,
	actor: "write",
	triggeringActor: "admin",
	authorsComplete: true,
	sameRepository: true,
	authors: ["dependabot", "maintain"],
} satisfies RunnerAccessObservation["run"];
const row: RunnerAccessObservation = {
	provider: "jog",
	label: "jog-4vcpu",
	repository: "Acme/App",
	visibility: "public",
	ownerType: "organization",
	observedAt: new Date(nowMs).toISOString(),
	installed: true,
	repositorySelected: true,
	enabled: true,
	waitlisted: false,
	creditsAvailable: true,
	sizeAvailable: true,
	runnerGroup: group,
	run,
};
const check = (
	patch: Partial<RunnerAccessObservation> = {},
	request: Partial<RunnerAccessRequest> = {},
) =>
	evaluateRunnerAccess(
		runnerAccessPolicies.jog,
		{ ...job, ...request },
		{ observations: [{ ...row, ...patch }], nowMs },
	);

describe("repository scoped runner access", () => {
	it("keeps opposite repository decisions independent of order and casing", () => {
		const blocked = {
			...row,
			repository: "acme/other",
			repositorySelected: false,
		};
		for (const observations of [
			[row, blocked],
			[blocked, row],
		]) {
			expect(
				evaluateRunnerAccess(runnerAccessPolicies.jog, job, {
					observations,
					nowMs,
				}).allowed,
			).toBe(true);
			expect(
				evaluateRunnerAccess(
					runnerAccessPolicies.jog,
					{ ...job, repository: "ACME/other" },
					{ observations, nowMs },
				).outcome,
			).toBe("denied");
		}
		for (const observations of [[], [row, row], [blocked]]) {
			expect(
				evaluateRunnerAccess(runnerAccessPolicies.jog, job, {
					observations,
					nowMs,
				}).outcome,
			).toBe("unknown");
		}
	});
	it.each([
		[{ installed: false }, "provider.installed"],
		[{ repositorySelected: false }, "repository.selected"],
		[{ enabled: false }, "repository.enabled"],
		[{ waitlisted: true }, "provider.waitlist"],
		[{ creditsAvailable: false }, "provider.credits"],
		[{ sizeAvailable: false }, "provider.size"],
		[{ runnerGroup: { ...group, allowPublic: false } }, "group.public"],
		[
			{ runnerGroup: { ...group, repositories: "included" } },
			"group.repositories",
		],
		[{ runnerGroup: { ...group, workflows: "included" } }, "group.workflows"],
		[{ run: { ...run, actor: "read" } }, "run.actor"],
		[{ run: { ...run, triggeringActor: "triage" } }, "run.triggering-actor"],
		[{ run: { ...run, sameRepository: false } }, "pr.same-repository"],
		[{ run: { ...run, authors: ["admin", "none"] } }, "pr.authors"],
	] satisfies [Partial<RunnerAccessObservation>, string][])(
		"denies %j with %s",
		(patch, reason) => {
			const result = check(patch);
			expect(result.outcome).toBe("denied");
			expect(result.reasons).toContain(reason);
		},
	);
	it.each([
		{ run: { ...run, authorsComplete: false } },
		{ run: { ...run, authors: ["unknown"] } },
		{ run: undefined },
		{ run: { ...run, attempt: 1 } },
		{ run: { ...run, runId: "72" } },
		{ run: { ...run, event: "push" } },
		{ provider: "boat" },
		{ label: "jog" },
		{ runnerGroup: undefined },
		{ observedAt: new Date(nowMs - RUNNER_ACCESS_MAX_AGE_MS).toISOString() },
		{ observedAt: new Date(nowMs + 1).toISOString() },
	] satisfies Partial<RunnerAccessObservation>[])(
		"does not infer missing facts %j",
		(patch) => expect(check(patch).outcome).toBe("unknown"),
	);
	it.each([
		"push",
		"merge_group",
		"schedule",
		"workflow_dispatch",
		"repository_dispatch",
		"release",
	])(
		"admits %s for writers on personal repos without group settings",
		(event) => {
			expect(
				check(
					{
						ownerType: "user",
						runnerGroup: undefined,
						waitlisted: undefined,
						run: {
							...run,
							event,
							authors: undefined,
							authorsComplete: undefined,
						},
					},
					{ event },
				).allowed,
			).toBe(true);
		},
	);
	it.each([
		"pull_request_target",
		"workflow_run",
		"issue_comment",
		"pull_request_review",
		"discussion",
		"unknown",
	])("retains restrictions for previously public %s", (event) => {
		expect(check({}, { event }).outcome).toBe("denied");
		const privateJob = { visibility: "private" as const, event };
		expect(
			check({ visibility: "private", previouslyPublic: true }, privateJob)
				.outcome,
		).toBe("denied");
		expect(check({ visibility: "private" }, privateJob).outcome).toBe(
			"unknown",
		);
		expect(
			check({ visibility: "private", previouslyPublic: false }, privateJob)
				.outcome,
		).toBe("allowed");
	});
	it("denies forks, malformed sizes and malformed evidence", () => {
		expect(check({}, { fork: true }).reasons).toContain("job.fork");
		expect(check({}, { label: "jog-3vcpu" }).outcome).toBe("denied");
		for (const patch of [
			{ secret: "x" },
			{ installed: "true" },
			{ run: { ...run, actor: "MEMBER" } },
			{ repository: "*/app" },
		])
			expect(
				RunnerAccessObservationsSchema.safeParse([{ ...row, ...patch }])
					.success,
			).toBe(false);
	});
	it("checks group inclusion for Depot and WarpBuild and the install scope for Blacksmith", () => {
		for (const provider of ["depot", "warpbuild", "blacksmith"] as const) {
			const policy = runnerAccessPolicies[provider];
			const test = (patch: Partial<RunnerAccessObservation>) =>
				evaluateRunnerAccess(
					policy,
					{ ...job, provider },
					{
						nowMs,
						observations: [
							{
								...row,
								provider,
								runnerGroup: { ...group, repositories: "included" },
								...patch,
							},
						],
					},
				);
			expect(test({}).allowed).toBe(true);
			expect(test({ ownerType: "user" }).allowed).toBe(false);
			expect(test({ repositorySelected: false }).allowed).toBe(false);
			if (provider !== "blacksmith")
				expect(
					test({ runnerGroup: { ...group, repositories: "excluded" } }).allowed,
				).toBe(false);
		}
	});
	it("checks both identities on Boat reruns", () => {
		const boat = { ...row, provider: "boat", publicAllowed: true };
		for (const starterListed of [false, true]) {
			const observations = [
				{ ...boat, run: { ...run, authorListed: true, starterListed } },
			];
			expect(
				evaluateRunnerAccess(
					runnerAccessPolicies.boat,
					{ ...job, provider: "boat" },
					{ nowMs, observations },
				).allowed,
			).toBe(starterListed);
		}
	});
});
