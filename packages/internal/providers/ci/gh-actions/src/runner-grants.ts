import { readFile } from "node:fs/promises";
import { create } from "@bufbuild/protobuf";
import {
	type Account,
	evaluateRunnerAccess,
	type Job,
	type Lease,
	MACHINE_MAX_AGE_MS,
	type MachineDiscovery,
	MachineObservationSchema,
	type MachineTarget,
	machineForJob,
	machineVerdict,
	type Offer,
	RUNNER_ACCESS_MAX_AGE_MS,
	RunnerAccessObservationsSchema,
	RunnerGrantSchema,
	runnerTarget,
} from "@hobo/ci-core";
import {
	githubMachineTypes,
	HOSTED_RUNNER_PROVIDERS,
	runnerAccessPolicies,
} from "@hobo/ci-runner-catalog/runner-order";
import { z } from "zod";
import type { GithubTransport } from "./github.js";
import { GithubCiFile } from "./relay-answer/ci-file.js";
import { parseCiRunnerOrder } from "./runner-order-config.js";

export const RunnerEvidenceSchema = z.object({
	repositoryAccess: RunnerAccessObservationsSchema.default([]),
	machineInventory: z.array(MachineObservationSchema).max(256).default([]),
});

export type RunnerEvidenceSource = (
	targets: readonly MachineTarget[],
	signal: AbortSignal,
) => Promise<z.input<typeof RunnerEvidenceSchema>>;

export function fileRunnerEvidence(path: string): RunnerEvidenceSource {
	return async (_targets, signal) => {
		const text = await readFile(path, { encoding: "utf8", signal });
		if (Buffer.byteLength(text) > 262144)
			throw new Error("Runner evidence is too large");
		return RunnerEvidenceSchema.parse(JSON.parse(text));
	};
}

export async function applyMachineManifest(
	github: GithubTransport,
	job: Job,
	sha: string,
	workflow: string,
) {
	const contents = await new GithubCiFile(github, job.installationId).read(
		job.repository,
		sha,
	);
	if (contents === undefined) return;
	const result = parseCiRunnerOrder(contents, workflow.split("@")[0], job.name);
	if (result.source === "invalid")
		throw new Error("Invalid runner order in .hobo/ci.json");
	job.machine = machineForJob(result.order, job.name);
}

function nativeCapacity(offer: Offer) {
	const pricing = offer.sandboxPricing;
	if (offer.backend === "sandbox" && pricing)
		return [
			{
				label: offer.runsOn,
				capacity: { vcpus: pricing.vcpus, memoryGb: pricing.memoryMb / 1024 },
			},
		];
	return githubMachineTypes(offer.provider, true, "");
}

async function readEvidence(
	source: RunnerEvidenceSource | undefined,
	targets: readonly MachineTarget[],
) {
	if (!source || !targets.length) return RunnerEvidenceSchema.parse({});
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => {
				controller.abort();
				resolve(undefined);
			}, 3000);
		});
		const raw = await Promise.race([
			source(targets, controller.signal),
			timeout,
		]);
		return RunnerEvidenceSchema.parse(raw);
	} catch {
		return RunnerEvidenceSchema.parse({});
	} finally {
		clearTimeout(timer);
	}
}
export async function qualifyRunners(
	demand: Pick<Job | Lease, "repository" | "machine">,
	offers: Account["offers"],
	at: string,
	source: RunnerEvidenceSource | undefined,
	discovery?: MachineDiscovery,
) {
	const nowMs = Date.parse(at);
	let expires = nowMs + RUNNER_ACCESS_MAX_AGE_MS;
	const targetFor = (offer: Offer) => ({
		provider: offer.provider,
		label: offer.runsOn,
		repository: demand.repository,
	});
	const enabled = offers.filter((offer) => offer.enabled);
	const facts = await readEvidence(source, enabled.map(targetFor));
	const targets: string[] = [];
	const pending: Offer[] = [];
	for (const offer of enabled) {
		const target = targetFor(offer);
		const provider = HOSTED_RUNNER_PROVIDERS.find(
			(key) => key === offer.provider,
		);
		if (
			offer.backend === "gh-actions" &&
			(provider || offer.provider === "custom")
		) {
			const access = evaluateRunnerAccess(
				runnerAccessPolicies[provider ?? "custom"],
				{
					...target,
					visibility: "private",
					event: "workflow_dispatch",
					fork: false,
				},
				{ observations: facts.repositoryAccess, nowMs },
			);
			if (!access.allowed) continue;
			for (const row of facts.repositoryAccess)
				if (
					row.provider === target.provider &&
					row.label.toLowerCase() === target.label.toLowerCase() &&
					row.repository.toLowerCase() === target.repository.toLowerCase() &&
					row.visibility === "private"
				)
					expires = Math.min(
						expires,
						Date.parse(row.observedAt) + RUNNER_ACCESS_MAX_AGE_MS,
					);
		}
		if (demand.machine) {
			const flavors = nativeCapacity(offer);
			const observations = facts.machineInventory;
			const status = machineVerdict(demand.machine, target, flavors, {
				observations,
				nowMs,
			});
			if (
				status === "unknown" &&
				demand.machine.unknown === "probe" &&
				discovery
			)
				pending.push(offer);
			if (status !== "fit") continue;
			for (const row of observations)
				if (
					row.provider === target.provider &&
					row.label.toLowerCase() === target.label.toLowerCase() &&
					row.repository.toLowerCase() === target.repository.toLowerCase()
				)
					expires = Math.min(
						expires,
						Date.parse(row.observedAt) + MACHINE_MAX_AGE_MS,
					);
		}
		targets.push(runnerTarget(offer));
	}
	if (pending.length && discovery && demand.machine) {
		const observed = await discovery.discover(pending.map(targetFor), nowMs);
		for (const offer of pending) {
			const row = observed.find(
				(item) =>
					item.provider === offer.provider &&
					item.label.toLowerCase() === offer.runsOn.toLowerCase(),
			);
			if (
				!row ||
				machineVerdict(demand.machine, row, nativeCapacity(offer), {
					observations: [row],
					nowMs,
				}) !== "fit"
			)
				continue;
			expires = Math.min(
				expires,
				Date.parse(row.observedAt) + MACHINE_MAX_AGE_MS,
			);
			targets.push(runnerTarget(offer));
		}
	}
	return create(RunnerGrantSchema, {
		targets,
		expiresAt: new Date(expires).toISOString(),
	});
}
