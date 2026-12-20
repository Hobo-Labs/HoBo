import type { CredentialResolver } from "@hobo/cd-core";
import {
	UnconfirmedExecution,
	verifyBridgeExecution,
	verifyLivePermissions,
} from "@hobo/ci-gh-actions/cli-serve";
import {
	CiRelayClientError,
	createCiRelayClient,
} from "@hobo/ci-gh-actions/client";
import type { CommandResult } from "@hobo/commands";
import {
	GITHUB_APP_NEEDED_REFUSAL,
	GithubApiError,
	GithubAppNeeded,
	githubAppReader,
} from "./ci-github-app.js";

export async function runCiVerifyRunner(input: {
	repository: string;
	credentials: CredentialResolver | undefined;
	fetch: typeof fetch;
	execution?: { leaseId: string; origin: string; credential: string };
}): Promise<CommandResult> {
	const { repository, execution } = input;
	const github = githubAppReader({
		repository,
		credentials: input.credentials,
		fetch: input.fetch,
		scope: "hobo ci verify-runner",
	});
	async function probe(path: string) {
		try {
			return new Response(await github.read(path));
		} catch (error) {
			if (error instanceof GithubApiError && error.httpStatus !== undefined)
				return new Response(null, { status: error.httpStatus });
			throw error;
		}
	}
	try {
		if (!execution) {
			const repositoryId = await verifyLivePermissions(repository, probe);
			return {
				ok: true,
				message:
					"The GitHub App can read this repository and its runners. Workflow execution remains unverified.",
				data: {
					repository,
					repositoryId,
					permissionProbe: "passed",
					liveWorkflowExecutionProven: false,
				},
			};
		}
		const { leaseId, origin, credential } = execution;
		const client = createCiRelayClient({
			origin,
			accountToken: () => credential,
			fetch: input.fetch,
		});
		const lease = await client.getLease(leaseId);
		const policy = await client.getPolicy();
		const data = await verifyBridgeExecution({
			repository,
			leaseId,
			lease,
			policy,
			probe,
		});
		return {
			ok: true,
			message: `Verified job ${data.jobId} on ${data.runsOn}, host run ${data.hostRunId}, lease settlement and runner removal.`,
			data,
		};
	} catch (error) {
		if (error instanceof GithubAppNeeded) return GITHUB_APP_NEEDED_REFUSAL;
		const message =
			error instanceof UnconfirmedExecution
				? error.message
				: error instanceof CiRelayClientError
					? "The relay could not confirm the lease and policy."
					: "GitHub did not return complete execution evidence.";
		return {
			ok: false,
			status: "unverified",
			code: "HOBO_CI_RUNNER_UNVERIFIED",
			message,
			data: { liveWorkflowExecutionProven: false },
			remediation: [
				"Check the repo, GitHub App access and relay account. Retry after the original run and host have both completed and the lease has settled.",
			],
		};
	}
}
