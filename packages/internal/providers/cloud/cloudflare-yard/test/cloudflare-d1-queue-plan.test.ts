import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { bindle } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import {
	expectPricingCoverage,
	previewMappedResources,
	stub,
	withPlanDirectory,
} from "@hobo/iac-alchemy-integration/testing/yard-plan";
import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import {
	cloudflareD1DurableQueueMapper,
	withCloudflareD1DurableQueue,
} from "../src/cloudflare-d1-queue-mapper.js";

it("requires explicit pricing coverage for the mapped D1 durable queue", async () => {
	await withPlanDirectory("hobo-queue-plan-", async (dir) => {
		const app = bindle("jobs-app", (b) => ({
			jobs: b.queue().allow("enqueue", "dequeue"),
		}));
		const program = mapBindleToAlchemy(
			withCloudflareD1DurableQueue(app, { jobs: true }),
			{ queue: cloudflareD1DurableQueueMapper() },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database]),
		).pipe(Layer.provide(stub(Database)));
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const plan = await previewMappedResources({
			stack,
			dir,
			vendor: "cloudflare",
			productId: "d1",
			resources: [["jobs", Database.Type]],
			expectedChanges: 1,
		});
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"jobs",
		]);
		expectPricingCoverage(plan, [["jobs", "4"]], "d1");
	});
}, 30000);
