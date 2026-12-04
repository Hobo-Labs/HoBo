import { fileURLToPath } from "node:url";
import type { WebFunction } from "@alchemy.run/aws/Lambda";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Output from "alchemy/Output";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	awsBatchJobMappers,
	withAwsBatchJobs,
} from "../src/aws-batch-job-mapper.js";
import { awsHttpBindleMappers } from "../src/aws-http-mapper.js";
import type { AwsHttpEntrypoint } from "../src/aws-http-runtime.js";
import { defineAwsHttpSource } from "../src/aws-http-source.js";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "../src/bindle.js";

it("maps both Batch identities into the HTTP application environment", async () => {
	const definition = bindle("shop", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		return {
			worker,
			web: b
				.web(() => () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(worker),
		};
	});
	const selected = withAwsBatchJobs(definition, { worker: true });
	const source = defineAwsHttpSource({
		bindle: selected,
		applicationName: "web",
		environment: {},
		resolveStores: () => ({}),
		verifyBinding: () => true,
	});
	const mappers = awsHttpBindleMappers(
		{
			source,
			main: fileURLToPath(import.meta.url),
			authType: "IamAuth",
			maxEnvironments: 2,
			rateLimit: 100,
			sourceFence: {
				sourceDigest: `sha256:${"a".repeat(64)}`,
				environmentDigest: `sha256:${"b".repeat(64)}`,
				proofRef: "host:test",
				verify: () => true,
			},
			verifySource: () => true,
		},
		awsBatchJobMappers<AwsHttpEntrypoint, unknown>({
			image: "public.ecr.aws/example/worker:1",
			executionRoleArn: "arn:aws:iam::000000000000:role/job-execution",
			maxvCpus: 4,
		}),
	);
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(selected, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(
			Effect.provideService(StackContext, {
				name: "Shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
			Effect.provideService(Stage, "test"),
			Effect.provideService(AlchemyContext, {
				dotAlchemy: "/tmp",
				dev: false,
				adopt: false,
			}),
		) as Effect.Effect<AlchemyBindleMapping>,
	);
	const web = mapped.primary.web as WebFunction | undefined;
	if (!web?.Props.env) throw new Error("web mapping missing");
	expect(
		Object.keys(Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0)),
	).toEqual(["worker"]);
	expect(
		Object.keys(
			Output.resolveUpstream(web.Props.env.HOBO_RESOURCE_0_DEFINITION),
		),
	).toEqual(["worker-definition"]);
});
