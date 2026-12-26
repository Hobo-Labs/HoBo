import { fromJson, type JsonValue, toJson } from "@bufbuild/protobuf";
import { AccountStateSchema, LeaseSchema } from "@hobo/ci-core";

const leaseId = "c1db29f5-3618-48a7-a243-e24afbbddcce";
const runnerName = `hobo-${leaseId}`;
const requestedLabel = "hobo@jog/jog-4vcpu";
const native = "jog-4vcpu";
const repository = "example/project";
const original = "a".repeat(40);
const bridge = "b".repeat(40);
const binding = {
	accountId: "demo",
	repository,
	repositoryId: 19,
	installationId: 42,
};
const payer = {
	provider: "jog",
	providerAccountId: "runner-account",
	runsOn: native,
};
const completed = { status: "completed", conclusion: "success" };
const workflow = {
	...completed,
	head_branch: "main",
	run_started_at: "2026-12-18T10:00:01Z",
	updated_at: "2026-12-18T10:00:30Z",
	repository: { id: 19, private: true },
	head_repository: { id: 19 },
};

function read(
	description: string,
	path: string,
	body: JsonValue,
	status = 200,
) {
	return {
		description,
		request: { method: "GET", path },
		response: { status, body },
	};
}

export const relayProof = {
	provider: "HoboCiAccountControlApi",
	interactions: [
		read(
			"Read the settled lease",
			`/ci/accounts/self/leases/${leaseId}`,
			toJson(
				LeaseSchema,
				fromJson(LeaseSchema, {
					...binding,
					...payer,
					id: leaseId,
					offerId: "small",
					runnerId: 510,
					runnerName,
					requestedLabel,
					jobId: 205,
					originalRunId: 100,
					runAttempt: 2,
					hostRunId: 101,
					state: "completed",
					createdAt: "2026-12-18T10:00:04Z",
					settledAt: "2026-12-18T10:00:32Z",
					billedMinutes: 1,
				}),
			),
		),
		read(
			"Read the repository and payer bindings",
			"/ci/accounts/self/policy",
			toJson(
				AccountStateSchema,
				fromJson(AccountStateSchema, {
					revision: 3,
					account: {
						id: binding.accountId,
						offers: [
							{
								...payer,
								id: "small",
								enabled: true,
								backend: "gh-actions",
								bridgeAcknowledged: true,
							},
						],
					},
					connections: [
						{
							...binding,
							bridgeWorkflow: "bridge.yml",
							bridgeSha: bridge,
							dispatcherActorId: 32,
							allowedRefs: ["refs/heads/main"],
							allowedEvents: ["push"],
							trustedRepositoryAcknowledged: true,
						},
					],
				}),
			),
		),
	],
};

const actions = `repos/${repository}/actions`;
export const githubProof = {
	provider: "GitHubActionsRest",
	interactions: [
		read("Resolve the repository", `repos/${repository}`, {
			full_name: repository,
			id: 19,
		}),
		read("Verify runner visibility", `${actions}/runners`, {
			total_count: 0,
			runners: [],
		}),
		read(
			"Read the original workflow attempt",
			`${actions}/runs/100/attempts/2`,
			{
				...workflow,
				id: 100,
				run_attempt: 2,
				event: "push",
				head_sha: original,
				path: ".github/workflows/ci.yml",
				display_title: "CI",
				actor: { id: 27 },
			},
		),
		read("Read the assigned job", `${actions}/jobs/205`, {
			...completed,
			id: 205,
			name: "tests",
			head_sha: original,
			run_id: 100,
			run_attempt: 2,
			runner_name: runnerName,
			runner_id: 510,
			labels: [requestedLabel],
			steps: [{ ...completed, name: "Run tests" }],
			started_at: "2026-12-18T10:00:10Z",
			completed_at: "2026-12-18T10:00:24Z",
		}),
		read("Read the provider host workflow", `${actions}/runs/101`, {
			...workflow,
			id: 101,
			run_attempt: 1,
			event: "workflow_dispatch",
			head_sha: bridge,
			path: ".github/workflows/bridge.yml",
			display_title: `HoBo lease ${leaseId}`,
			actor: { id: 32 },
		}),
		read(
			"Confirm the host job graph",
			`${actions}/runs/101/attempts/1/jobs?per_page=100`,
			{
				total_count: 1,
				jobs: [
					{
						...completed,
						id: 210,
						name: "host",
						head_sha: bridge,
						run_id: 101,
						run_attempt: 1,
						labels: [native],
						started_at: "2026-12-18T10:00:07Z",
						completed_at: "2026-12-18T10:00:27Z",
					},
				],
			},
		),
		read(
			"Confirm the runner is absent",
			`${actions}/runners/510`,
			{ message: "Not Found" },
			404,
		),
	],
};
