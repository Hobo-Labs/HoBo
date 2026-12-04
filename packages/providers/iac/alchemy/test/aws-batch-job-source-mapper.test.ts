import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import { defineAwsBatchJobSource } from "../src/aws-batch-job-source.js";
import {
	awsBatchJobSourceRequirement,
	awsBoundBatchJobMappers,
} from "../src/aws-batch-job-source-mapper.js";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "../src/bindle.js";
import { alchemySourceFor } from "../src/source-fence.js";

function fixture() {
	const definition = bindle("shop", (b) => ({
		worker: b
			.job(() => async () => new Response("ok"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	const selected = withAwsBatchJobs(definition, { worker: true });
	const source = defineAwsBatchJobSource({
		bindle: selected,
		jobName: "worker",
	});
	let trusted = true;
	const path = realpathSync(fileURLToPath(import.meta.url));
	const options = {
		image: `public.ecr.aws/example/worker@sha256:${"c".repeat(64)}`,
		executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
		maxvCpus: 4,
		source,
		sourcePath: path,
		sourceFence: {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:test",
			verify: () => trusted,
		},
		verifyImage: () => trusted,
	};
	return {
		selected,
		source,
		options,
		revoke: () => {
			trusted = false;
		},
	};
}
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
it("binds the exact entrypoint to an attested immutable image and revalidates it", async () => {
	const f = fixture();
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			f.selected,
			awsBoundBatchJobMappers(f.options),
			requirements,
		).pipe(
			Effect.provideService(StackContext, {
				name: "shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const definition = mapped.resources.find(
		(item) => item.Type === "AWS.Batch.JobDefinition",
	);
	if (!definition) throw new Error("job definition missing");
	const source = alchemySourceFor(definition);
	expect(source?.claim).toMatchObject(
		awsBatchJobSourceRequirement("shop", "worker", f.options.sourcePath),
	);
	expect(source?.verify(source.claim)).toBe(true);
	f.revoke();
	expect(source?.verify(source.claim)).toBe(false);
});
it("rejects changed source identity, unattested images, and mutable tags", () => {
	const f = fixture();
	const other = bindle("shop", (b) => ({
		worker: b
			.job(() => async () => new Response("different"))
			.with(sessionReplay({ enabled: false }))
			.allow("submit"),
	}));
	expect(() =>
		mapBindleToAlchemy(
			withAwsBatchJobs(other, { worker: true }),
			awsBoundBatchJobMappers(f.options),
			requirements,
		),
	).toThrow("SOURCE_FENCE_UNVERIFIED");
	expect(() =>
		awsBoundBatchJobMappers({ ...f.options, image: "example/worker:latest" }),
	).toThrow("immutable image");
	expect(() =>
		awsBoundBatchJobMappers({ ...f.options, verifyImage: () => false }),
	).toThrow("SOURCE_FENCE_UNVERIFIED");
	let authorized = true;
	expect(() =>
		awsBoundBatchJobMappers({
			...f.options,
			sourceFence: { ...f.options.sourceFence, verify: () => authorized },
			verifyImage: () => {
				authorized = false;
				return true;
			},
		}),
	).toThrow("SOURCE_FENCE_UNVERIFIED");
});
