import {
	type AccountState,
	grantedRunner,
	type Lease,
	providerOffer,
} from "@hobo/ci-core";
import {
	compareFinancialTime,
	validFinancialTime,
} from "@hobo/economics-broker";
import { z } from "zod";
import {
	bridgeLabel,
	trustedHost,
	trustedOriginal,
} from "./bridge-identity.js";
import { GithubRunSchema } from "./github.js";
import { githubCiProviders } from "./provider-contracts.js";

export class UnconfirmedExecution extends Error {}

function requireEvidence(
	condition: boolean,
	message: string,
): asserts condition {
	if (!condition) throw new UnconfirmedExecution(message);
}

export async function verifyLivePermissions(
	repository: string,
	probe: (path: string) => Promise<Response>,
	removed?: Pick<Lease, "runnerId" | "runnerName">,
) {
	requireEvidence(
		/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(
			repository,
		),
		"invalid repository",
	);
	const repo = await probe(`repos/${repository}`);
	requireEvidence(
		repo.status === 200,
		`GitHub repository readiness failed (${repo.status}). Workflow execution unproven`,
	);
	const identity = z
		.object({ id: z.number().int().positive(), full_name: z.string() })
		.parse(await repo.json());
	requireEvidence(
		identity.full_name.toLowerCase() === repository.toLowerCase(),
		"GitHub repository identity mismatch",
	);
	const runners = await probe(`repos/${repository}/actions/runners`);
	requireEvidence(
		runners.status === 200,
		`GitHub runner readiness failed (${runners.status}). Workflow execution unproven`,
	);
	const visible = z
		.object({
			total_count: z.number().int().nonnegative(),
			runners: z.array(
				z.object({ id: z.number().int().positive(), name: z.string() }),
			),
		})
		.parse(await runners.json());
	requireEvidence(
		!removed ||
			!visible.runners.some(
				(r) => r.id === removed.runnerId || r.name === removed.runnerName,
			),
		"GitHub still lists the runner.",
	);
	return identity.id;
}

const CompletedJob = z.object({
	id: z.number().int().positive(),
	run_id: z.number().int().positive(),
	run_attempt: z.number().int().positive(),
	head_sha: z.string().regex(/^[a-f0-9]{40}$/),
	status: z.literal("completed"),
	conclusion: z.literal("success"),
	labels: z.array(z.string()).length(1),
	name: z.string(),
	started_at: z.string(),
	completed_at: z.string(),
});

const WorkflowJob = CompletedJob.extend({
	runner_id: z.number().int().positive(),
	runner_name: z.string(),
	steps: z.array(
		z.object({
			name: z.string(),
			status: z.string(),
			conclusion: z.string().nullable(),
		}),
	),
});

function settled(lease: Lease) {
	return (
		lease.state === "completed" &&
		[
			lease.jobId,
			lease.originalRunId,
			lease.runAttempt,
			lease.repositoryId,
			lease.installationId,
			lease.hostRunId,
			lease.runnerId,
		].every((id) => Number.isSafeInteger(id) && id > 0) &&
		lease.hostRunId !== lease.originalRunId &&
		(lease.actualJobId === 0 || lease.actualJobId === lease.jobId) &&
		lease.runnerName === `hobo-${lease.id}` &&
		lease.requestedLabel !== "" &&
		[lease.billedMinutes, lease.paidMicros].every(
			(amount) => Number.isSafeInteger(amount) && amount >= 0,
		) &&
		validFinancialTime(lease.createdAt) &&
		validFinancialTime(lease.settledAt) &&
		compareFinancialTime(lease.createdAt, lease.settledAt) <= 0
	);
}

function inOrder(times: string[]) {
	return times.every(
		(time, i) =>
			validFinancialTime(time) &&
			(i === 0 || compareFinancialTime(times[i - 1] ?? "", time) <= 0),
	);
}

export async function verifyBridgeExecution(input: {
	repository: string;
	leaseId: string;
	lease: Lease;
	policy: AccountState;
	probe: (path: string) => Promise<Response>;
}) {
	const { repository, leaseId, lease, policy, probe } = input;
	requireEvidence(
		lease.id === leaseId && settled(lease),
		"The lease has no matching, settled runner claim.",
	);
	const { account } = policy;
	const connection = policy.connections.find(
		(entry) =>
			entry.accountId === lease.accountId &&
			entry.repositoryId === lease.repositoryId &&
			entry.installationId === lease.installationId &&
			entry.repository.toLowerCase() === repository.toLowerCase(),
	);
	requireEvidence(
		account !== undefined &&
			account.id === lease.accountId &&
			connection !== undefined &&
			lease.repository.toLowerCase() === repository.toLowerCase(),
		"The account or repository binding has changed.",
	);
	const offer = providerOffer(account, lease, githubCiProviders);
	requireEvidence(
		offer.runsOn === lease.runsOn &&
			grantedRunner(lease, offer, lease.createdAt),
		"The offer or machine grant does not match the claim.",
	);
	const repositoryId = await verifyLivePermissions(repository, probe, lease);
	requireEvidence(
		repositoryId === lease.repositoryId,
		"GitHub repository identifier mismatch.",
	);
	const actions = `repos/${repository}/actions/`;
	async function read<T>(path: string, schema: z.ZodType<T>): Promise<T> {
		const response = await probe(actions + path);
		requireEvidence(
			response.status === 200,
			"GitHub did not confirm the run or job.",
		);
		return schema.parse(await response.json());
	}
	const original = await read(
		`runs/${lease.originalRunId}/attempts/${lease.runAttempt}`,
		GithubRunSchema,
	);
	requireEvidence(
		original.id === lease.originalRunId &&
			original.run_attempt === lease.runAttempt &&
			trustedOriginal(original, connection) &&
			original.status === "completed" &&
			original.conclusion === "success",
		"Original workflow attempt did not succeed under this binding.",
	);
	const job = await read(`jobs/${lease.jobId}`, WorkflowJob);
	requireEvidence(
		job.id === lease.jobId &&
			job.run_id === original.id &&
			job.run_attempt === original.run_attempt &&
			job.head_sha === original.head_sha &&
			job.runner_id === lease.runnerId &&
			job.runner_name === lease.runnerName &&
			bridgeLabel(lease, job.labels, offer) !== undefined &&
			job.steps.some(
				(step) =>
					step.status === "completed" &&
					step.conclusion === "success" &&
					step.name.trim() !== "" &&
					!/^(?:Set up job$|Complete job$|Post |Initialize containers$|Stop containers$)/i.test(
						step.name,
					),
			),
		"The original job did not confirm this runner, request and a successful workflow step.",
	);
	const host = await read(`runs/${lease.hostRunId}`, GithubRunSchema);
	requireEvidence(
		host.id === lease.hostRunId &&
			trustedHost(host, connection, lease) &&
			host.status === "completed" &&
			host.conclusion === "success",
		"Provider host identity or completion mismatch.",
	);
	const graph = await read(
		`runs/${lease.hostRunId}/attempts/1/jobs?per_page=100`,
		z.object({
			total_count: z.literal(1),
			jobs: z.array(CompletedJob).length(1),
		}),
	);
	const worker = graph.jobs[0];
	requireEvidence(
		worker !== undefined &&
			worker.id !== job.id &&
			worker.name === "host" &&
			worker.run_id === host.id &&
			worker.run_attempt === host.run_attempt &&
			worker.head_sha === host.head_sha &&
			worker.labels[0]?.toLowerCase() === lease.runsOn.toLowerCase(),
		"The host job did not confirm the selected provider label.",
	);
	requireEvidence(
		inOrder([
			lease.createdAt,
			worker.started_at,
			job.started_at,
			job.completed_at,
			worker.completed_at,
			lease.settledAt,
		]),
		"Job timestamps do not fit the settled host interval.",
	);
	const runner = await probe(`${actions}runners/${lease.runnerId}`);
	requireEvidence(
		runner.status === 404,
		"GitHub has not confirmed removal of the runner.",
	);
	return {
		liveWorkflowExecutionProven: true,
		repository,
		repositoryId,
		leaseId,
		provider: lease.provider,
		requestedLabel: lease.requestedLabel,
		runsOn: lease.runsOn,
		originalRunId: original.id,
		runAttempt: original.run_attempt,
		headSha: original.head_sha,
		jobId: job.id,
		runnerId: job.runner_id,
		runnerRemoved: true,
		hostRunId: host.id,
		hostJobId: worker.id,
		settledAt: lease.settledAt,
		billedMinutes: lease.billedMinutes,
		paidMicros: lease.paidMicros,
	};
}
