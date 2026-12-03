import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { it } from "node:test";
import { asList, asObject, asText } from "../ci/attestation.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

it("runs pricing models and affected suites for stacked pull requests", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const events = asObject(workflow.on);
	const pull = asObject(events?.pull_request);
	const push = asObject(events?.push);
	assert.ok(pull);
	assert.ok(push);
	assert.equal(pull.branches, undefined);
	assert.equal(pull["branches-ignore"], undefined);
	assert.deepEqual(asList(push.branches), ["main"]);
	for (const event of [pull, push]) {
		const patterns = asList(event.paths)?.map(asText);
		assert.ok(patterns?.every((pattern) => pattern !== undefined));
		for (const path of [
			"packages/economics/pricing/model/IacDestroyPricing.tla",
			"packages/economics/pricing/model/IacFixedPricing.tla",
			"packages/economics/pricing/model/IacPricingScope.tla",
			"packages/economics/pricing/src/quote.ts",
			"packages/economics/pricing/src/fixed-charge-coverage.ts",
			"packages/economics/broker/model/IacBudget.tla",
			"packages/economics/broker/model/IacPricedReceipt.tla",
			"packages/economics/broker/model/IacPricedReceipt.cfg",
			"packages/economics/broker/src/iac-target.ts",
			"packages/cloud/core/model/IacTransitions.tla",
			"packages/cloud/core/src/orchestrator/recovery.ts",
			"packages/foundation/core/src/ports/durable-messaging.ts",
			"packages/foundation/core/test/durable-messaging-model.test.ts",
			"packages/runtime/core/src/durable-messaging-host.ts",
			"packages/runtime/core/test/durable-messaging-async-component.test.ts",
			"packages/runtime/rivet/src/distributed-journal.ts",
			"packages/runtime/rivet/test/distributed-journal.test.ts",
			"packages/runtime/core/model/DurableTopic.tla",
			"packages/runtime/core/model/DurableTopic.cfg",
			"packages/runtime/core/model/DeclaredTopics.tla",
			"packages/runtime/core/model/DeclaredTopics.cfg",
			"packages/runtime/core/model/TopicProvisioning.tla",
			"packages/runtime/core/model/TopicProvisioning.cfg",
			"packages/runtime/core/model/check-topic-provisioning.mts",
			"packages/iac/alchemy-rivet/model/BindleTopicMapping.tla",
			"packages/iac/alchemy-rivet/model/BindleTopicMapping.cfg",
			"packages/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts",
			"packages/iac/alchemy-rivet/model/BindleMessagingMapping.tla",
			"packages/iac/alchemy-rivet/model/BindleMessagingMapping.cfg",
			"packages/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
			"packages/data/core/model/AtomicDocumentEngine.tla",
			"packages/data/core/model/AtomicDocumentEngine.cfg",
			"packages/data/core/model/check-atomic-document-engine.mts",
			"packages/data/core/model/DocumentRecordScope.tla",
			"packages/data/core/model/DocumentRecordScope.cfg",
			"packages/data/core/model/check-document-record-scope.mts",
			"packages/data/core/model/BindleDocumentGrants.tla",
			"packages/data/core/model/BindleDocumentGrants.cfg",
			"packages/data/core/model/check-bindle-document-grants.mts",
			"packages/runtime/core/model/TopicPolicy.tla",
			"packages/runtime/core/model/TopicPolicy.cfg",
			"packages/runtime/core/model/BindleTopicGrants.tla",
			"packages/runtime/core/model/BindleTopicGrants.cfg",
			"packages/runtime/core/model/TopicJournal.tla",
			"packages/runtime/core/model/TopicJournal.cfg",
			"packages/runtime/core/model/check-topic-journal.mts",
			"packages/runtime/core/model/BindleTopicClient.tla",
			"packages/runtime/core/model/BindleTopicClient.cfg",
			"packages/runtime/core/model/check-topic-policy.mts",
			"scripts/check-durable-topic-model.ts",
			"packages/testing/conformance/src/durable-messaging-conformance.ts",
			"packages/testing/conformance/test/durable-messaging-conformance.test.ts",
			"packages/wasm/wit/wit/deps/hobo-durable-messaging/hobo-durable-messaging.wit",
			"packages/foundation/core/model/JobSubmission.tla",
			"packages/foundation/core/model/JobSubmission.cfg",
			"packages/foundation/core/model/check-job-submission.mts",
			"packages/iac/alchemy/model/AwsViteMapping.tla",
			"packages/iac/alchemy/test/run-official-aws-emulator.mts",
			"packages/iac/alchemy/model/AwsViteMapping.cfg",
			"packages/iac/alchemy/model/HttpUiMapping.tla",
			"packages/iac/alchemy/model/HttpUiMapping.cfg",
			"packages/iac/alchemy/model/check-http-ui-mapping.mts",
			"packages/iac/alchemy/model/check-aws-vite.mts",
			"packages/iac/alchemy/model/AwsStaticSchedule.tla",
			"packages/iac/alchemy/model/AwsStaticSchedule.cfg",
			"packages/iac/alchemy/model/check-aws-static-schedule.mts",
			"packages/iac/alchemy/model/AwsCryptoOperation.tla",
			"packages/iac/alchemy/model/AwsCryptoOperation.cfg",
			"packages/iac/alchemy/model/check-aws-crypto.mts",
			"packages/iac/alchemy/model/AwsGraphCapture.tla",
			"packages/iac/alchemy/model/AwsGraphCapture.cfg",
			"packages/iac/alchemy/model/check-aws-graph-capture.mts",
			"packages/iac/alchemy/model/AwsDocumentRetry.tla",
			"packages/iac/alchemy/model/AwsDocumentRetry.cfg",
			"packages/iac/alchemy/model/check-aws-document-retry.mts",
			"packages/iac/alchemy/model/AwsJobDependency.tla",
			"packages/iac/alchemy/model/AwsJobDependency.cfg",
			"packages/iac/alchemy/model/check-aws-job-dependency.mts",
			"packages/iac/alchemy/model/AwsBatchJobSources.tla",
			"packages/iac/alchemy/model/AwsBatchJobSources.cfg",
			"packages/iac/alchemy/model/check-aws-batch-job-sources.mts",
			"packages/iac/alchemy/model/AwsBatchJobSource.tla",
			"packages/iac/alchemy/model/AwsBatchJobSource.cfg",
			"packages/iac/alchemy/model/check-aws-batch-job-source.mts",
			"packages/iac/alchemy/model/AwsHttpJobBinding.tla",
			"packages/iac/alchemy/model/AwsHttpJobBinding.cfg",
			"packages/iac/alchemy/model/check-aws-http-job-binding.mts",
			"packages/iac/alchemy/model/check-aws-batch-job-source.mts",
			"packages/iac/alchemy/model/DependencyGroups.tla",
			"packages/iac/alchemy/model/DependencyGroups.cfg",
			"packages/iac/alchemy/model/check-dependency-groups.mts",
			"packages/iac/alchemy/model/check-aws-http-job-binding.mts",
			"packages/iac/alchemy/model/check-aws-batch-job-source.mts",
			"packages/iac/alchemy/model/AwsHttpDocumentBinding.tla",
			"packages/iac/alchemy/model/AwsHttpDocumentBinding.cfg",
			"packages/iac/alchemy/model/check-aws-http-document-binding.mts",
			"packages/iac/alchemy/model/check-dependency-groups.mts",
			"packages/iac/alchemy/model/check-aws-http-job-binding.mts",
			"packages/iac/alchemy/model/check-aws-batch-job-source.mts",
			"packages/iac/alchemy/model/AwsSourceRevalidation.tla",
			"packages/iac/alchemy/model/AwsSourceRevalidation.cfg",
			"packages/iac/alchemy/model/check-aws-source-revalidation.mts",
			"packages/iac/alchemy/model/IacGrant.tla",
			"packages/iac/alchemy/model/SharedMapping.tla",
			"packages/iac/alchemy/model/SharedMapping.cfg",
			"packages/iac/alchemy/model/RivetQueue.tla",
			"packages/iac/alchemy/model/RivetQueue.cfg",
			"packages/iac/alchemy/model/check-rivet-queue.mts",
			"packages/iac/alchemy/model/RivetKv.tla",
			"packages/iac/alchemy/model/RivetKv.cfg",
			"packages/iac/alchemy/model/check-rivet-kv.mts",
			"packages/iac/alchemy/model/RivetHttpKv.tla",
			"packages/iac/alchemy/model/RivetHttpKv.cfg",
			"packages/iac/alchemy/model/check-rivet-http-kv.mts",
			"packages/iac/alchemy/model/RivetHttpQueue.tla",
			"packages/iac/alchemy/model/RivetHttpQueue.cfg",
			"packages/iac/alchemy/model/RivetNamespace.tla",
			"packages/foundation/core/model/NotificationSubmission.tla",
			"packages/foundation/core/model/NotificationSubmission.cfg",
			"packages/foundation/core/model/check-notification-submission.mts",
			"packages/foundation/core/model/check-job-submission.mts",
			"packages/foundation/core/model/MessagingSettlement.tla",
			"packages/foundation/core/model/MessagingSettlement.cfg",
			"packages/foundation/core/model/check-messaging-settlement.mts",
			"packages/foundation/core/model/DurableQueue.tla",
			"packages/foundation/core/model/DurableQueue.cfg",
			"packages/runtime/core/model/check-queue-grant-mapping.mts",
			"packages/runtime/core/model/check-bindle-queue-host.mts",
			"packages/runtime/core/model/BindleQueueHost.tla",
			"packages/runtime/core/model/BindleQueueHost.cfg",
			"packages/runtime/core/model/check-queue-actor-capacity.mts",
			"packages/foundation/core/model/check-durable-queue.mts",
			"packages/foundation/core/model/AtomicQueueCas.tla",
			"packages/foundation/core/model/AtomicQueueCas.cfg",
			"packages/foundation/core/model/check-atomic-queue-cas.mts",
			"packages/foundation/core/model/QueueCompaction.tla",
			"packages/foundation/core/model/QueueCompaction.cfg",
			"packages/foundation/core/model/check-queue-compaction.mts",
			"packages/foundation/core/model/MessagingExhaustion.tla",
			"packages/foundation/core/model/MessagingExhaustion.cfg",
			"packages/foundation/core/model/check-messaging-exhaustion.mts",
			"packages/iac/alchemy/model/RivetNamespace.cfg",
			"packages/iac/alchemy/model/check-rivet-namespace.mts",
			"packages/iac/alchemy/model/CloudflareGrant.tla",
			"packages/iac/alchemy/model/CloudflareGrant.cfg",
			"packages/iac/alchemy/model/check-cloudflare-grants.mts",
			"packages/iac/alchemy/model/CloudflareSecret.tla",
			"packages/iac/alchemy/model/CloudflareSecret.cfg",
			"packages/iac/alchemy/model/check-cloudflare-secret.mts",
			"packages/iac/alchemy-rivet/model/check-http-topic-bus.mts",
			"packages/iac/alchemy/model/check-rivet-http-queue.mts",
			"packages/iac/alchemy/src/index.ts",
			"test/iac-alchemy-integration.test.ts",
			"packages/iac/alchemy-rivet/src/index.ts",
			"packages/iac/alchemy-rivet/model/RivetHttpTopicBus.tla",
			"packages/iac/alchemy-rivet/model/RivetHttpTopicBus.cfg",
			"packages/iac/alchemy-rivet/model/check-http-topic-bus.mts",
			"packages/iac/alchemy-rivet/test/rivet-topic-bus-alchemy.test.ts",
			"packages/economics/dispatcher/model/IacRouting.tla",
			"packages/economics/dispatcher/src/iac-target-routing.ts",
			"packages/manifest/provider/src/billing.ts",
			"scripts/check-iac-models.ts",
			"scripts/lib/bounded-tlc.ts",
			"scripts/test/bounded-tlc.test.ts",
			"scripts/test/pricing-workflow-model-trigger.test.ts",
			".github/workflows/pricing-ci.yml",
		])
			assert.ok(
				patterns.some((pattern) => matchesGlob(path, pattern)),
				path,
			);
	}
	const jobs = asObject(workflow.jobs);
	const pricingSteps = asList(asObject(jobs?.["pricing-gate"])?.steps);
	assert.ok(
		pricingSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"scripts/test/pricing-workflow-model-trigger.test.ts",
			),
		),
	);
	const testStep = pricingSteps
		?.map((step) => asText(asObject(step)?.run))
		.find((run) => run?.includes("pnpm exec turbo run build test"));
	assert.ok(testStep);
	const words = new Set(testStep.split(/\s+/u));
	for (const name of [
		"@hobo/pricing",
		"@hobo/broker",
		"@hobo/cloud",
		"@hobo/core",
		"@hobo/runtime",
		"@hobo/runtime-rivet",
		"@hobo/conformance",
		"@hobo/wit",
		"@hobo/iac-alchemy",
		"@hobo/alchemy-rivet",
		"@hobo/dispatcher",
		"@hobo/events",
		"@hobo/provider-manifest",
	])
		assert.ok(words.has(`--filter=${name}`), name);
	assert.ok(
		pricingSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"pnpm --filter @hobo/wit run wit:check",
			),
		),
	);
	const integrationIndex =
		pricingSteps?.findIndex((step) =>
			asText(asObject(step)?.run)?.includes(
				"test/iac-alchemy-integration.test.ts",
			),
		) ?? -1;
	const prerequisitesIndex =
		pricingSteps?.findIndex((step) => {
			const run = asText(asObject(step)?.run);
			return (
				run?.includes("turbo run build") &&
				run.includes("--filter=@hobo/bindles") &&
				run.includes("--filter=@hobo/runtime-local")
			);
		}) ?? -1;
	assert.ok(integrationIndex >= 0, "Alchemy financial integration must run");
	assert.ok(
		prerequisitesIndex >= 0 && prerequisitesIndex < integrationIndex,
		"Alchemy integration prerequisites must build before the test",
	);
	const simulatorJob = asObject(jobs?.["aws-emulator"]);
	assert.equal(asText(simulatorJob?.needs), "route");
	assert.equal(
		asText(simulatorJob?.["runs-on"]),
		asText(asObject(jobs?.["pricing-gate"])?.["runs-on"]),
	);
	const simulatorSteps = asList(simulatorJob?.steps);
	const checkout = simulatorSteps?.find((step) =>
		asText(asObject(step)?.uses)?.startsWith("actions/checkout@"),
	);
	assert.equal(asObject(asObject(checkout)?.with)?.clean, false);
	const simulatorBuild =
		simulatorSteps?.findIndex((step) =>
			asText(asObject(step)?.run)?.includes("turbo run build"),
		) ?? -1;
	const simulatorTest =
		simulatorSteps?.findIndex((step) =>
			asText(asObject(step)?.run)?.includes(
				"pnpm --filter @hobo/iac-alchemy run test:aws-emulator",
			),
		) ?? -1;
	assert.ok(
		simulatorBuild >= 0 && simulatorTest > simulatorBuild,
		"official AWS emulator tests must run after their dependencies build",
	);
	const modelSteps = asList(asObject(jobs?.["pricing-models"])?.steps);
	const modelCheck = modelSteps
		?.map(asObject)
		.find(
			(step) => asText(step?.name) === "Verify tool digest and check models",
		);
	assert.equal(
		asText(asObject(modelCheck?.env)?.JAVA_TOOL_OPTIONS),
		"-XX:ActiveProcessorCount=2",
	);
	for (const checker of [
		"scripts/test/bounded-tlc.test.ts",
		"scripts/check-iac-models.ts",
		"scripts/check-durable-topic-model.ts",
		"packages/runtime/core/model/check-topic-provisioning.mts",
		"packages/runtime/core/model/check-topic-journal.mts",
		"packages/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts",
		"packages/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
		"packages/data/core/model/check-atomic-document-engine.mts",
		"packages/data/core/model/check-document-record-scope.mts",
		"packages/data/core/model/check-bindle-document-grants.mts",
		"packages/foundation/core/model/check-messaging-settlement.mts",
		"packages/foundation/core/model/check-notification-submission.mts",
		"packages/foundation/core/model/check-job-submission.mts",
		"packages/runtime/core/model/check-queue-grant-mapping.mts",
		"packages/runtime/core/model/check-bindle-queue-host.mts",
		"packages/runtime/core/model/check-queue-actor-capacity.mts",
		"packages/foundation/core/model/check-durable-queue.mts",
		"packages/foundation/core/model/check-atomic-queue-cas.mts",
		"packages/foundation/core/model/check-queue-compaction.mts",
		"packages/foundation/core/model/check-messaging-exhaustion.mts",
		"packages/iac/alchemy/model/check-aws-vite.mts",
		"packages/iac/alchemy/model/check-aws-static-schedule.mts",
		"packages/iac/alchemy/model/check-aws-crypto.mts",
		"packages/iac/alchemy/model/check-aws-source-revalidation.mts",
		"packages/iac/alchemy/model/check-aws-graph-capture.mts",
		"packages/iac/alchemy/model/check-aws-document-retry.mts",
		"packages/iac/alchemy/model/check-aws-http-document-binding.mts",
		"packages/iac/alchemy/model/check-dependency-groups.mts",
		"packages/iac/alchemy/model/check-aws-http-job-binding.mts",
		"packages/iac/alchemy/model/check-aws-batch-job-source.mts",
		"packages/iac/alchemy/model/check-aws-batch-job-sources.mts",
		"packages/iac/alchemy/model/check-aws-job-dependency.mts",
		"packages/iac/alchemy/model/check-rivet-queue.mts",
		"packages/iac/alchemy/model/check-rivet-kv.mts",
		"packages/iac/alchemy/model/check-rivet-http-kv.mts",
		"packages/iac/alchemy/model/check-rivet-http-queue.mts",
		"packages/iac/alchemy/model/check-rivet-namespace.mts",
		"packages/iac/alchemy/model/check-cloudflare-grants.mts",
		"packages/iac/alchemy/model/check-cloudflare-secret.mts",
	])
		assert.ok(
			modelSteps?.some((step) =>
				asText(asObject(step)?.run)?.includes(checker),
			),
			checker,
		);
});

it("runs the core provider-boundary check when source or workspace dependencies change", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const events = asObject(workflow.on);
	for (const event of [
		asObject(events?.pull_request),
		asObject(events?.push),
	]) {
		const patterns = asList(event?.paths)?.map(asText);
		assert.ok(patterns?.every((pattern) => pattern !== undefined));
		for (const path of [
			"packages/testing/core/src/json.ts",
			"packages/capability/trust/package.json",
			"packages/economics/broker/src/iac-target.ts",
			"apps/hobo/package.json",
			"tools/schema-tools/package.json",
			"examples/durable-agent/package.json",
			"site/package.json",
			"media/package.json",
			"external/ts-autocode",
			"pnpm-workspace.yaml",
			"test/iac-alchemy-core-boundary.test.ts",
		])
			assert.ok(
				patterns.some((pattern) => matchesGlob(path, pattern)),
				path,
			);
	}
	const jobs = asObject(workflow.jobs);
	const steps = asList(asObject(jobs?.["pricing-gate"])?.steps);
	assert.ok(
		steps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts",
			),
		),
	);
});
