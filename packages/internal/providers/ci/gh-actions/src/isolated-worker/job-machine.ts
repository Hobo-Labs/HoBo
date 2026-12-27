import { create } from "@bufbuild/protobuf";
import {
	type Job,
	type Offer,
	OfferSchema,
	type RunnerMachineClass,
	type RunnerMachineNeeds,
} from "@hobo/ci-core";
import {
	RUNNER_FINANCIAL_MODELS,
	runnerModelForOffer,
} from "@hobo/ci-runner-catalog/runner-financial-catalog";
import { githubRunnerCatalog } from "@hobo/ci-runner-catalog/runner-order";
import { hostedOfferLabel, isGithubStandardLabel } from "../label-offer.js";
import {
	memoryRequestForJob,
	resolveWorkerMemoryConfig,
} from "./memory-classes.js";

export const JOB_SIZING = resolveWorkerMemoryConfig(
	{},
	{ totalMemoryMb: 1_048_576, trunkSlots: 0 },
);

export function jobMachineNeeds(
	job: Pick<Job, "name" | "memoryMb" | "vcpus">,
): RunnerMachineNeeds {
	const memoryMb =
		job.memoryMb || memoryRequestForJob(job.name, JOB_SIZING).memoryMb;
	return {
		memoryGb: memoryMb / 1024,
		vcpus: job.vcpus || undefined,
	};
}

export function labelMachine(
	provider: string,
	label: string,
	publicRepository: boolean,
): RunnerMachineClass | undefined {
	return offerMachine(
		create(OfferSchema, { provider, runsOn: label, backend: "gh-actions" }),
		publicRepository,
	);
}

export function offerMachine(
	offer: Offer,
	publicRepository: boolean,
): RunnerMachineClass | undefined {
	if (offer.provider === "github" && offer.backend === "gh-actions") {
		if (!isGithubStandardLabel(offer.runsOn)) return undefined;
		return RUNNER_FINANCIAL_MODELS.find(
			({ id }) =>
				id ===
				(publicRepository ? "github-hosted-public" : "github-hosted-private"),
		)?.machine;
	}
	if (offer.backend !== "gh-actions") return undefined;
	if (offer.provider === "jog") {
		const size = /^jog(?:-max)?(?:-(2|4|8|16|32)vcpu)?$/.exec(offer.runsOn);
		if (!size) return undefined;
		const vcpus = Number(size[1] ?? 2);
		return { vcpus, memoryGb: 4 * vcpus };
	}
	const modelled = runnerModelForOffer(offer)?.machine;
	if (modelled) return modelled;
	const size = [...githubRunnerCatalog.hosted.values()]
		.flatMap(({ sizes }) => sizes)
		.find(({ label }) => hostedOfferLabel(label) === offer.runsOn);
	return size && { vcpus: size.vcpus, memoryGb: Number.POSITIVE_INFINITY };
}
