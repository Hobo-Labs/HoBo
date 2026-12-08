import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, matchesGlob } from "node:path";
import { it } from "node:test";
import { asList, asObject, asText } from "../ci/attestation.mts";
import { parseLane, plan } from "../ci/ci-lanes.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

type PullRequestLane = Readonly<{
	events: readonly string[];
	paths: readonly string[];
	needs: Readonly<Record<string, boolean>>;
	shards?: number;
}>;

function pullRequestLane(id: string): PullRequestLane & { script: string } {
	const lane = JSON.parse(
		readFileSync(`scripts/ci/lanes/${id}.json`, "utf8"),
	) as PullRequestLane;
	assert.deepEqual(lane.events, ["pull_request"], id);
	return {
		...lane,
		script: readFileSync(`scripts/ci/lanes/${id}.sh`, "utf8"),
	};
}

function laneCommands(script: string): string[] {
	return script
		.replace(/\\\n\s*/gu, " ")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
}

const pricingLanes = ["pricing-gate", "pricing-models", "aws-emulator"].map(
	pullRequestLane,
);

it("selects each pricing lane when its own configuration or script changes", () => {
	for (const id of ["pricing-gate", "pricing-models", "aws-emulator"]) {
		const file = `${id}.json`;
		const lane = parseLane(
			readFileSync(`scripts/ci/lanes/${file}`, "utf8"),
			file,
		);
		for (const extension of ["json", "sh"]) {
			const changed = `scripts/ci/lanes/${id}.${extension}`;
			const result = plan({
				lanes: [lane],
				event: "pull_request",
				changed: [changed],
				attestedJobs: [],
				scope: () => ({ needed: true, reason: "" }),
				targetSeconds: 480,
				maxBuckets: 16,
				cpus: 4,
			});
			assert.equal(result.skipped.length, 0, changed);
			assert.equal(result.planned.length, lane.shards ?? 1, changed);
		}
	}
});

it("runs every workflow pricing model in the pricing lane", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const jobs = asObject(workflow.jobs);
	const steps = asList(asObject(jobs?.["pricing-models"])?.steps);
	assert.ok(steps);
	const lane = pricingLanes[1]?.script;
	assert.ok(lane);
	const modelBlock = /models=\(\n([\s\S]*?)\n\)/u.exec(lane)?.[1];
	assert.ok(modelBlock);
	const laneModels = modelBlock
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	assert.equal(
		new Set(laneModels).size,
		laneModels.length,
		"duplicate lane model",
	);
	for (const model of laneModels) {
		assert.ok(existsSync(model), `lane model file missing: ${model}`);
	}
	const models = steps.flatMap((step) =>
		(asText(asObject(step)?.run) ?? "")
			.split("\n")
			.map(
				(line) => /^\s*node --experimental-strip-types (\S+)/u.exec(line)?.[1],
			)
			.filter(
				(path): path is string =>
					path !== undefined &&
					(path.includes("/model/") || path.startsWith("scripts/checks/")),
			),
	);
	assert.ok(models.length > 0);
	for (const model of models) {
		assert.ok(existsSync(model), `model file missing: ${model}`);
		assert.ok(laneModels.includes(model), `pricing-models lane: ${model}`);
	}
});

it("runs pricing models and affected suites for stacked pull requests", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const events = asObject(workflow.on);
	const push = asObject(events?.push);
	assert.equal(events?.pull_request, undefined);
	assert.equal(events?.merge_group, undefined);
	assert.ok(push);
	assert.deepEqual(asList(push.branches), ["main"]);
	const pushPatterns = asList(push.paths)?.map(asText);
	assert.ok(pushPatterns?.every((pattern) => pattern !== undefined));
	for (const patterns of [
		pushPatterns as string[],
		...pricingLanes.map((lane) => [...lane.paths]),
	]) {
		for (const path of [
			"packages/economics/pricing/model/IacDestroyPricing.tla",
			"packages/economics/pricing/model/IacFixedPricing.tla",
			"packages/economics/pricing/model/IacPricingScope.tla",
			"packages/economics/pricing/src/quote.ts",
			"packages/economics/pricing/src/fixed-charge-coverage.ts",
			"packages/economics/broker/model/IacBudget.tla",
			"packages/economics/broker/model/IacFinancialExpectation.tla",
			"packages/economics/broker/model/IacFinancialExpectation.cfg",
			"packages/economics/broker/model/CatalogPricing.tla",
			"packages/economics/broker/model/CatalogPricing.cfg",
			"packages/economics/broker/model/check-catalog-pricing.mts",
			"packages/economics/broker/model/QuotedCatalog.tla",
			"packages/economics/broker/model/QuotedCatalog.cfg",
			"packages/economics/broker/model/check-quoted-catalog.mts",
			"packages/economics/broker/model/YardUnpricedQuote.tla",
			"packages/economics/broker/model/YardUnpricedQuote.cfg",
			"packages/economics/broker/model/check-yard-unpriced-quote.mts",
			"packages/economics/broker/model/YardQuoteEnumeration.tla",
			"packages/economics/broker/model/YardQuoteEnumeration.cfg",
			"packages/economics/broker/model/check-yard-quote-enumeration.mts",
			"packages/economics/broker/model/YardQuoteSearch.tla",
			"packages/economics/broker/model/YardQuoteSearch.cfg",
			"packages/economics/broker/model/check-yard-quote-search.mts",
			"packages/economics/broker/model/IacPricedReceipt.tla",
			"packages/economics/broker/model/IacPricedReceipt.cfg",
			"packages/economics/broker/src/iac-target.ts",
			"packages/economics/backend-routing/src/index.ts",
			"packages/core/control-plane/model/IacTransitions.tla",
			"packages/core/control-plane/model/CatalogRoutingDisclosure.tla",
			"packages/core/control-plane/model/CatalogRoutingDisclosure.cfg",
			"packages/core/control-plane/model/check-catalog-routing-disclosure.mts",
			"packages/core/control-plane/src/orchestrator/recovery.ts",
			"packages/core/kernel/model/JobSubmission.tla",
			"packages/core/kernel/model/JobSubmission.cfg",
			"packages/core/kernel/model/check-job-submission.mts",
			"packages/core/kernel/src/ports/job.ts",
			"packages/core/kernel/src/ports/durable-messaging.ts",
			"packages/core/kernel/test/durable-messaging-model.test.ts",
			"packages/runtime/core/src/durable-messaging-host.ts",
			"packages/runtime/core/model/SchedulerOutcome.tla",
			"packages/runtime/core/model/SchedulerOutcome.cfg",
			"packages/runtime/core/model/check-scheduler-outcome.mts",
			"packages/runtime/core/model/check-job-wit-host.mts",
			"packages/runtime/core/model/check-bindle-job-grants.mts",
			"packages/runtime/core/model/check-bindle-schedule-grants.mts",
			"packages/providers/runtime/rivet/model/SchedulerReservation.tla",
			"packages/providers/runtime/rivet/model/SchedulerReservation.cfg",
			"packages/providers/runtime/rivet/model/check-scheduler-reservation.mts",
			"packages/providers/runtime/rivet/model/CalendarSchedule.tla",
			"packages/providers/runtime/rivet/model/CalendarSchedule.cfg",
			"packages/providers/runtime/rivet/model/check-calendar-schedule.mts",
			"packages/providers/runtime/rivet/model/JobReservation.tla",
			"packages/providers/runtime/rivet/model/JobReservation.cfg",
			"packages/providers/runtime/rivet/model/check-job-reservation.mts",
			"packages/providers/iac/alchemy-rivet/model/BindleSchedulerMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/BindleSchedulerMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-bindle-scheduler-mapping.mts",
			"packages/providers/iac/alchemy-rivet/model/check-bindle-job-mapping.mts",
			"packages/runtime/core/test/durable-messaging-async-component.test.ts",
			"packages/providers/runtime/rivet/src/distributed-journal.ts",
			"packages/providers/runtime/rivet/test/distributed-journal.test.ts",
			"packages/runtime/core/model/DurableTopic.tla",
			"packages/runtime/core/model/DurableTopic.cfg",
			"packages/runtime/core/model/DeclaredTopics.tla",
			"packages/runtime/core/model/DeclaredTopics.cfg",
			"packages/runtime/core/model/AtomicTopicBus.tla",
			"packages/runtime/core/model/AtomicTopicBus.cfg",
			"packages/runtime/core/model/check-atomic-topic-bus.mts",
			"packages/runtime/core/model/TopicProvisioning.tla",
			"packages/runtime/core/model/TopicProvisioning.cfg",
			"packages/runtime/core/model/check-topic-provisioning.mts",
			"packages/providers/iac/alchemy-rivet/model/RivetDocumentBinding.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetDocumentBinding.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-rivet-document-binding.mts",
			"packages/providers/iac/alchemy-rivet/model/RivetKvBinding.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetKvBinding.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-rivet-kv-binding.mts",
			"packages/providers/iac/alchemy-rivet/model/RivetMessagingBudget.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetMessagingBudget.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
			"packages/providers/iac/alchemy-rivet/model/BindleComposedMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/BindleComposedMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-bindle-composed-mapping.mts",
			"packages/providers/iac/alchemy-rivet/model/BindleMessagingMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/BindleMessagingMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
			"packages/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
			"packages/providers/iac/alchemy-rivet/model/BindleTopicMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/BindleTopicMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
			"packages/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
			"packages/providers/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts",
			"packages/data/core/model/DocumentRecordScope.tla",
			"packages/data/core/model/DocumentRecordScope.cfg",
			"packages/data/core/model/check-document-record-scope.mts",
			"packages/data/core/model/BindleDocumentGrants.tla",
			"packages/data/core/model/BindleDocumentGrants.cfg",
			"packages/data/core/model/check-bindle-document-grants.mts",
			"packages/data/sqlite/model/SqliteAuthorityCapacity.tla",
			"packages/data/sqlite/model/SqliteAuthorityCapacity.cfg",
			"packages/data/sqlite/model/check-sqlite-authority-capacity.mts",
			"packages/data/sqlite/model/SqliteDocumentExecutor.tla",
			"packages/data/sqlite/model/SqliteDocumentExecutor.cfg",
			"packages/data/sqlite/model/check-sqlite-document-executor.mts",
			"packages/data/core/model/AtomicDocumentEngine.tla",
			"packages/data/core/model/AtomicDocumentEngine.cfg",
			"packages/data/sqlite/model/check-sqlite-document-executor.mts",
			"packages/data/core/model/check-atomic-document-engine.mts",
			"packages/runtime/core/model/TopicPolicy.tla",
			"packages/runtime/core/model/TopicPolicy.cfg",
			"packages/runtime/core/model/BindleTopicGrants.tla",
			"packages/runtime/core/model/BindleTopicGrants.cfg",
			"packages/runtime/core/model/TopicJournal.tla",
			"packages/runtime/core/model/TopicJournal.cfg",
			"packages/runtime/core/model/check-topic-journal.mts",
			"packages/runtime/core/model/AtomicTopicJournal.tla",
			"packages/runtime/core/model/AtomicTopicJournal.cfg",
			"packages/runtime/core/model/check-atomic-topic-journal.mts",
			"packages/runtime/core/model/AtomicTopicDeadLetter.tla",
			"packages/runtime/core/model/AtomicTopicDeadLetter.cfg",
			"packages/runtime/core/model/check-atomic-topic-dead-letter.mts",
			"packages/runtime/core/model/BindleTopicClient.tla",
			"packages/runtime/core/model/BindleTopicClient.cfg",
			"packages/runtime/core/model/check-topic-policy.mts",
			"scripts/checks/durable-topic-model.ts",
			"packages/testing/conformance/src/durable-messaging-conformance.ts",
			"packages/testing/conformance/test/durable-messaging-conformance.test.ts",
			"packages/runtime/wit/wit/deps/hobo-durable-messaging/hobo-durable-messaging.wit",
			"packages/providers/iac/alchemy/model/AwsTopicSubscriptionBinding.tla",
			"packages/providers/iac/alchemy/model/AwsTopicSubscriptionBinding.cfg",
			"packages/providers/iac/alchemy/model/check-aws-topic-subscription-binding.mts",
			"packages/providers/iac/alchemy/model/AwsHttpDocumentBinding.tla",
			"packages/providers/iac/alchemy/model/AwsHttpDocumentBinding.cfg",
			"packages/providers/iac/alchemy/model/check-aws-http-document-binding.mts",
			"packages/providers/iac/alchemy/model/AwsJobDependency.tla",
			"packages/providers/iac/alchemy/model/AwsJobDependency.cfg",
			"packages/providers/iac/alchemy/model/check-aws-job-dependency.mts",
			"packages/providers/iac/alchemy/model/AwsBatchJobSources.tla",
			"packages/providers/iac/alchemy/model/AwsBatchJobSources.cfg",
			"packages/providers/iac/alchemy/model/check-aws-batch-job-sources.mts",
			"packages/providers/iac/alchemy/model/AwsBatchJobSource.tla",
			"packages/providers/iac/alchemy/model/AwsBatchJobSource.cfg",
			"packages/providers/iac/alchemy/model/check-aws-batch-job-source.mts",
			"packages/providers/iac/alchemy/model/AwsHttpJobBinding.tla",
			"packages/providers/iac/alchemy/model/AwsHttpJobBinding.cfg",
			"packages/providers/iac/alchemy/model/check-aws-http-job-binding.mts",
			"packages/providers/iac/alchemy/model/DependencyGroups.tla",
			"packages/providers/iac/alchemy/model/DependencyGroups.cfg",
			"packages/providers/iac/alchemy/model/check-dependency-groups.mts",
			"packages/providers/iac/alchemy/model/AwsDocumentRetry.tla",
			"packages/providers/iac/alchemy/model/AwsDocumentRetry.cfg",
			"packages/providers/iac/alchemy/model/check-aws-document-retry.mts",
			"packages/providers/iac/alchemy/model/AwsHttpTopicBinding.tla",
			"packages/providers/iac/alchemy/model/AwsHttpTopicBinding.cfg",
			"packages/providers/iac/alchemy/model/check-aws-http-topic-binding.mts",
			"packages/providers/iac/alchemy/model/AwsSharedTopicBinding.tla",
			"packages/providers/iac/alchemy/model/AwsSharedTopicBinding.cfg",
			"packages/providers/iac/alchemy/model/check-aws-shared-topic-binding.mts",
			"packages/providers/iac/alchemy/model/AwsTopicComponentRouting.tla",
			"packages/providers/iac/alchemy/model/AwsTopicComponentRouting.cfg",
			"packages/providers/iac/alchemy/model/check-aws-topic-component-routing.mts",
			"packages/runtime/core/model/TopicHostComposition.tla",
			"packages/runtime/core/model/TopicHostComposition.cfg",
			"packages/runtime/core/model/check-topic-host-composition.mts",
			"packages/providers/iac/alchemy/model/AwsViteMapping.tla",
			"packages/providers/iac/alchemy/test/run-official-aws-emulator.mts",
			"packages/providers/iac/alchemy/model/AwsViteMapping.cfg",
			"packages/providers/iac/alchemy/model/HttpUiMapping.tla",
			"packages/providers/iac/alchemy/model/HttpUiMapping.cfg",
			"packages/providers/iac/alchemy/model/check-http-ui-mapping.mts",
			"packages/providers/iac/alchemy/model/check-aws-vite.mts",
			"packages/providers/iac/alchemy/model/AwsStaticSchedule.tla",
			"packages/providers/iac/alchemy/model/CloudflareD1Queue.tla",
			"packages/providers/iac/alchemy/model/CloudflareD1Queue.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-d1-queue.mts",
			"packages/providers/iac/alchemy/model/CloudflareD1DocumentBatch.tla",
			"packages/providers/iac/alchemy/model/CloudflareD1DocumentBatch.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-d1-document-batch.mts",
			"packages/providers/iac/alchemy/model/CloudflareD1DocumentInit.tla",
			"packages/providers/iac/alchemy/model/CloudflareD1DocumentInit.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-d1-document-init.mts",
			"packages/providers/iac/alchemy/model/CloudflareD1DocumentVerifier.tla",
			"packages/providers/iac/alchemy/model/CloudflareD1DocumentVerifier.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-d1-document-verifier.mts",
			"packages/providers/iac/alchemy/model/TopicBusPartitions.tla",
			"packages/providers/iac/alchemy/model/TopicBusPartitions.cfg",
			"packages/providers/iac/alchemy/model/check-topic-bus-partitions.mts",
			"packages/providers/iac/alchemy/model/CloudflareMessagingRequests.tla",
			"packages/providers/iac/alchemy/model/CloudflareMessagingRequests.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-messaging-requests.mts",
			"packages/providers/iac/alchemy/model/CloudflareScheduleBinding.tla",
			"packages/providers/iac/alchemy/model/CloudflareScheduleBinding.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-schedule-binding.mts",
			"packages/providers/iac/alchemy/model/AwsRolloutStrategy.tla",
			"packages/providers/iac/alchemy/model/AwsRolloutStrategy.cfg",
			"packages/providers/iac/alchemy/model/check-aws-rollout-strategy.mts",
			"packages/providers/iac/alchemy/model/CloudflareContainerMapping.tla",
			"packages/providers/iac/alchemy/model/CloudflareContainerMapping.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-container-mapping.mts",
			"packages/providers/iac/alchemy/model/ExternalAdmission.tla",
			"packages/providers/iac/alchemy/model/ExternalAdmission.cfg",
			"packages/providers/iac/alchemy/model/check-external-admission.mts",
			"packages/manifest/provider/model/ManifestPricingSnapshot.tla",
			"packages/manifest/provider/model/ManifestPricingSnapshot.cfg",
			"packages/manifest/provider/model/check-manifest-pricing-snapshot.mts",
			"packages/providers/iac/alchemy/model/ExternalCheckCapacity.tla",
			"packages/providers/iac/alchemy/model/ExternalCheckCapacity.cfg",
			"packages/providers/iac/alchemy/model/check-external-check-capacity.mts",
			"packages/providers/iac/alchemy/model/ExistingExternal.tla",
			"packages/providers/iac/alchemy/model/ExistingExternal.cfg",
			"packages/providers/iac/alchemy/model/check-existing-external.mts",
			"packages/providers/iac/alchemy/model/ContainerPorts.tla",
			"packages/providers/iac/alchemy/model/ContainerPorts.cfg",
			"packages/providers/iac/alchemy/model/check-container-ports.mts",
			"packages/providers/iac/alchemy/model/AwsStaticSchedule.cfg",
			"packages/providers/iac/alchemy/model/check-aws-static-schedule.mts",
			"packages/providers/iac/alchemy/model/AwsCryptoOperation.tla",
			"packages/providers/iac/alchemy/model/AwsCryptoOperation.cfg",
			"packages/providers/iac/alchemy/model/check-aws-crypto.mts",
			"packages/providers/iac/alchemy/model/AwsGraphCapture.tla",
			"packages/providers/iac/alchemy/model/AwsGraphCapture.cfg",
			"packages/providers/iac/alchemy/model/check-aws-graph-capture.mts",
			"packages/providers/iac/alchemy/model/AwsSourceRevalidation.tla",
			"packages/providers/iac/alchemy/model/AwsSourceRevalidation.cfg",
			"packages/providers/iac/alchemy/model/check-aws-source-revalidation.mts",
			"packages/providers/iac/alchemy/model/RuntimeEffectFence.tla",
			"packages/providers/iac/alchemy/model/RuntimeEffectFence.cfg",
			"packages/providers/iac/alchemy/model/check-runtime-effect-fence.mts",
			"packages/providers/iac/alchemy/model/IacGrant.tla",
			"packages/providers/iac/alchemy/model/SharedMapping.tla",
			"packages/providers/iac/alchemy/model/SharedMapping.cfg",
			"packages/providers/iac/alchemy/model/RivetQueue.tla",
			"packages/providers/iac/alchemy/model/RivetQueue.cfg",
			"packages/providers/iac/alchemy/model/check-rivet-queue.mts",
			"packages/providers/iac/alchemy/model/RivetKv.tla",
			"packages/providers/iac/alchemy/model/RivetKv.cfg",
			"packages/providers/iac/alchemy/model/check-rivet-kv.mts",
			"packages/providers/iac/alchemy/model/RivetHttpKv.tla",
			"packages/providers/iac/alchemy/model/RivetHttpKv.cfg",
			"packages/providers/iac/alchemy/model/check-rivet-http-kv.mts",
			"packages/providers/iac/alchemy/model/RivetHttpQueue.tla",
			"packages/providers/iac/alchemy/model/RivetHttpQueue.cfg",
			"packages/providers/iac/alchemy/model/RivetNamespace.tla",
			"packages/core/kernel/model/NotificationSubmission.tla",
			"packages/core/kernel/model/NotificationSubmission.cfg",
			"packages/core/kernel/model/check-notification-submission.mts",
			"packages/core/kernel/model/MessagingSettlement.tla",
			"packages/core/kernel/model/MessagingSettlement.cfg",
			"packages/core/kernel/model/check-messaging-settlement.mts",
			"packages/runtime/core/model/QueueActorCapacity.tla",
			"packages/runtime/core/model/QueueActorCapacity.cfg",
			"packages/runtime/core/model/check-queue-actor-capacity.mts",
			"packages/runtime/core/model/BindleQueueHost.tla",
			"packages/runtime/core/model/BindleKvGrants.tla",
			"packages/runtime/core/model/BindleKvGrants.cfg",
			"packages/runtime/core/model/check-bindle-kv-grants.mts",
			"packages/runtime/core/model/BindleKvScope.tla",
			"packages/runtime/core/model/BindleKvScope.cfg",
			"packages/runtime/core/model/check-bindle-kv-scope.mts",
			"packages/runtime/core/model/BindleStorageStartup.tla",
			"packages/runtime/core/model/BindleStorageStartup.cfg",
			"packages/runtime/core/model/check-bindle-storage-startup.mts",
			"packages/runtime/core/model/BindleExternalScope.tla",
			"packages/runtime/core/model/BindleExternalScope.cfg",
			"packages/runtime/core/model/check-bindle-external-scope.mts",
			"packages/runtime/core/model/WebSocketSessions.tla",
			"packages/runtime/core/model/WebSocketSessions.cfg",
			"packages/runtime/core/model/check-websocket-sessions.mts",
			"packages/runtime/core/model/WebSocketAdmission.tla",
			"packages/runtime/core/model/WebSocketAdmission.cfg",
			"packages/runtime/core/model/check-websocket-admission.mts",
			"packages/runtime/core/model/WebSocketComponentStartup.tla",
			"packages/runtime/core/model/WebSocketComponentStartup.cfg",
			"packages/runtime/core/model/check-websocket-component-startup.mts",
			"packages/runtime/core/model/WebSocketCallbackOutcome.tla",
			"packages/runtime/core/model/WebSocketCallbackOutcome.cfg",
			"packages/runtime/core/model/WebSocketDispatcherBound.tla",
			"packages/runtime/core/model/WebSocketDispatcherBound.cfg",
			"packages/runtime/core/model/WebSocketCompositionBound.tla",
			"packages/runtime/core/model/WebSocketCompositionBound.cfg",
			"packages/runtime/core/model/WebSocketCompositePorts.tla",
			"packages/runtime/core/model/WebSocketCompositePorts.cfg",
			"packages/providers/iac/alchemy-rivet/model/NativeDurableKv.tla",
			"packages/providers/iac/alchemy-rivet/model/NativeDurableKv.cfg",
			"packages/providers/iac/alchemy-rivet/model/NativeWebSocketLifecycle.tla",
			"packages/providers/iac/alchemy-rivet/model/NativeWebSocketLifecycle.cfg",
			"packages/providers/iac/alchemy-rivet/model/NativeWebSocketMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/NativeWebSocketMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/NativeWebSocketKvMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/NativeWebSocketKvMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts",
			"packages/runtime/core/model/check-websocket-callback-outcome.mts",
			"packages/runtime/core/src/websocket-sessions.ts",
			"packages/runtime/core/model/BindleKvStartup.tla",
			"packages/runtime/core/model/BindleKvStartup.cfg",
			"packages/runtime/core/model/check-bindle-kv-startup.mts",
			"packages/runtime/core/model/MessagingScopeStartup.tla",
			"packages/runtime/core/model/MessagingScopeStartup.cfg",
			"packages/runtime/core/model/check-messaging-scope-startup.mts",
			"packages/runtime/core/model/BindleBucketObjects.tla",
			"packages/runtime/core/model/BindleBucketObjects.cfg",
			"packages/runtime/core/model/check-bindle-bucket-objects.mts",
			"packages/runtime/core/model/TopicInterfaceOutcome.tla",
			"packages/runtime/core/model/TopicInterfaceOutcome.cfg",
			"packages/runtime/core/model/check-topic-interface-outcome.mts",
			"packages/runtime/core/model/QueueInputOutcome.tla",
			"packages/runtime/core/model/QueueInputOutcome.cfg",
			"packages/runtime/core/model/check-queue-input-outcome.mts",
			"packages/runtime/core/model/MessagingOperationTimer.tla",
			"packages/runtime/core/model/MessagingOperationTimer.cfg",
			"packages/runtime/core/model/check-messaging-operation-timer.mts",
			"packages/runtime/core/model/ObjectWitOutcome.tla",
			"packages/runtime/core/model/ObjectWitOutcome.cfg",
			"packages/runtime/core/model/check-object-wit-outcome.mts",
			"packages/runtime/core/model/WebSocketClose.tla",
			"packages/runtime/core/model/WebSocketClose.cfg",
			"packages/runtime/core/model/WebSocketCloseQueue.tla",
			"packages/runtime/core/model/WebSocketCloseQueue.cfg",
			"packages/runtime/core/model/check-websocket-close.mts",
			"packages/runtime/core/model/BindleKvTimer.tla",
			"packages/runtime/core/model/BindleKvTimer.cfg",
			"packages/runtime/core/model/check-bindle-kv-timer.mts",
			"packages/runtime/core/model/BindleQueueHost.cfg",
			"packages/runtime/core/model/check-bindle-queue-host.mts",
			"packages/runtime/core/model/QueueGrantMapping.tla",
			"packages/runtime/core/model/QueueGrantMapping.cfg",
			"packages/runtime/core/model/check-queue-grant-mapping.mts",
			"packages/core/kernel/model/DurableQueue.tla",
			"packages/core/kernel/model/DurableQueue.cfg",
			"packages/core/kernel/model/check-durable-queue.mts",
			"packages/core/kernel/model/AtomicQueueCas.tla",
			"packages/core/kernel/model/AtomicQueueCas.cfg",
			"packages/core/kernel/model/check-atomic-queue-cas.mts",
			"packages/core/kernel/model/QueueCompaction.tla",
			"packages/core/kernel/model/QueueCompaction.cfg",
			"packages/core/kernel/model/check-queue-compaction.mts",
			"packages/core/kernel/model/MessagingExhaustion.tla",
			"packages/core/kernel/model/MessagingExhaustion.cfg",
			"packages/core/kernel/model/check-messaging-exhaustion.mts",
			"packages/providers/iac/alchemy/model/RivetNamespace.cfg",
			"packages/providers/iac/alchemy/model/check-rivet-namespace.mts",
			"packages/providers/iac/alchemy/model/ResourceLifecycle.tla",
			"packages/providers/iac/alchemy/model/ResourceLifecycle.cfg",
			"packages/providers/iac/alchemy/model/check-resource-lifecycle.mts",
			"packages/providers/iac/alchemy/src/lifecycle-capabilities.ts",
			"packages/providers/iac/alchemy/model/CloudflareGrant.tla",
			"packages/providers/iac/alchemy/model/CloudflareGrant.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-grants.mts",
			"packages/providers/iac/alchemy/model/CloudflareSecret.tla",
			"packages/providers/iac/alchemy/model/CloudflareSecret.cfg",
			"packages/providers/iac/alchemy/model/check-cloudflare-secret.mts",
			"packages/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts",
			"packages/providers/iac/alchemy/model/check-rivet-http-queue.mts",
			"packages/providers/iac/alchemy/src/index.ts",
			"packages/providers/cloud/cloudflare-yard/model/ExternalEndpointBinding.tla",
			"packages/providers/cloud/cloudflare-yard/test/cloudflare-external-mapper.test.ts",
			"test/iac-alchemy-integration.test.ts",
			"packages/providers/iac/alchemy-rivet/src/index.ts",
			"packages/providers/iac/alchemy-rivet/model/RivetHttpTopicBus.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetHttpTopicBus.cfg",
			"packages/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts",
			"packages/providers/iac/alchemy-rivet/test/rivet-topic-bus-alchemy.test.ts",
			"packages/economics/dispatcher/model/IacRouting.tla",
			"packages/economics/dispatcher/src/iac-target-routing.ts",
			"packages/manifest/provider/src/billing.ts",
			"scripts/checks/iac-models.ts",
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
	assert.equal(jobs?.route, undefined);
	const relay = asObject(jobs?.["relay-pricing-gate"]);
	assert.match(
		asText(relay?.uses) ?? "",
		/^relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}$/u,
	);
	const pricingGate = asObject(jobs?.["pricing-gate"]);
	assert.deepEqual(asList(pricingGate?.needs), ["relay-pricing-gate"]);
	assert.equal(
		asText(pricingGate?.["runs-on"]),
		"${{ needs.relay-pricing-gate.outputs.runner }}",
	);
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
		"@hobo/economics-pricing",
		"@hobo/economics-broker",
		"@hobo/control-plane",
		"@hobo/core",
		"@hobo/runtime-core",
		"@hobo/runtime-rivet",
		"@hobo/testing-conformance",
		"@hobo/runtime-wit",
		"@hobo/iac-alchemy",
		"@hobo/iac-alchemy-rivet",
		"@hobo/economics-dispatcher",
		"@hobo/data-events",
		"@hobo/manifest-provider",
	])
		assert.ok(words.has(`--filter=${name}`), name);
	assert.ok(
		pricingSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"pnpm --filter @hobo/runtime-wit run wit:check",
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
	assert.deepEqual(asList(simulatorJob?.needs), ["relay-aws-emulator"]);
	assert.equal(asObject(jobs?.["relay-aws-emulator"])?.needs, undefined);
	assert.equal(
		asText(simulatorJob?.if),
		"${{ !cancelled() && needs.relay-aws-emulator.result == 'success' }}",
	);
	assert.equal(
		asText(simulatorJob?.["runs-on"]),
		"${{ needs.relay-aws-emulator.outputs.runner }}",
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
				"pnpm --filter @hobo/yard-aws run test:aws-emulator",
			),
		) ?? -1;
	assert.ok(
		simulatorBuild >= 0 && simulatorTest > simulatorBuild,
		"official AWS emulator tests must run after their dependencies build",
	);
	const storageTypechecks = (simulatorSteps ?? [])
		.map((step) => asText(asObject(step)?.run) ?? "")
		.filter((run) =>
			run.includes(
				"tsc --noEmit -p packages/providers/cloud/cloudflare-yard/tsconfig.cloudflare-storage-tests.json",
			),
		);
	assert.equal(
		storageTypechecks.length,
		1,
		"Cloudflare test types must be checked once",
	);
	const storageTypecheck = storageTypechecks[0];
	assert.ok(storageTypecheck);
	assert.ok(
		storageTypecheck.indexOf("tsc --noEmit") <
			storageTypecheck.indexOf("vitest run"),
		"Cloudflare test types must be checked before the first suite",
	);
	const simulatorFiles = [
		"cloudflare-external-runtime.test.ts",
		"cloudflare-external-mapper.test.ts",
		"cloudflare-external-budget.test.ts",
		"cloudflare-external-routing.test.ts",
		"cloudflare-kv-wit.test.ts",
		"cloudflare-kv-deadlines.test.ts",
		"cloudflare-kv-workerd.test.ts",
		"cloudflare-native-kv.test.ts",
		"cloudflare-r2-wit.test.ts",
		"cloudflare-r2-workerd.test.ts",
		"cloudflare-native-r2.test.ts",
		"cloudflare-storage-component-workerd.test.ts",
		"cloudflare-d1-queue.test.ts",
		"cloudflare-d1-queue-plan.test.ts",
		"cloudflare-d1-queue-component.test.ts",
		"cloudflare-d1-topic-bus.test.ts",
		"cloudflare-d1-topic-bus-plan.test.ts",
		"cloudflare-d1-topic-component.test.ts",
		"cloudflare-d1-document.test.ts",
		"cloudflare-d1-document-plan.test.ts",
		"cloudflare-d1-composed-plan.test.ts",
		"cloudflare-r2-queue-composition.test.ts",
		"cloudflare-r2-queue-financial.test.ts",
		"cloudflare-http-workerd-compat.test.ts",
		"cloudflare-static-schedule.test.ts",
		"cloudflare-static-schedule-plan.test.ts",
		"cloudflare-support-report.test.ts",
		"cloudflare-container-workerd.test.ts",
	];
	for (const file of simulatorFiles) {
		const index =
			simulatorSteps?.findIndex((step) =>
				asText(asObject(step)?.run)?.includes(file),
			) ?? -1;
		assert.ok(
			index > simulatorBuild,
			`${file} must run after dependencies build`,
		);
	}
	const [gate, models, emulator] = pricingLanes as [
		(typeof pricingLanes)[number],
		(typeof pricingLanes)[number],
		(typeof pricingLanes)[number],
	];
	const laneModelBlock = /models=\(\n([\s\S]*?)\n\)/u.exec(models.script)?.[1];
	assert.ok(laneModelBlock);
	const laneModels = new Set(
		laneModelBlock
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean),
	);
	const modelScheduled = (checker: string) =>
		checker === "scripts/test/bounded-tlc.test.ts"
			? laneCommands(models.script).includes(
					`node --experimental-strip-types --test ${checker}`,
				)
			: laneModels.has(checker);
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
		"scripts/checks/iac-models.ts",
		"packages/core/control-plane/model/check-catalog-routing-disclosure.mts",
		"packages/economics/broker/model/check-catalog-pricing.mts",
		"packages/economics/broker/model/check-quoted-catalog.mts",
		"packages/economics/broker/model/check-yard-unpriced-quote.mts",
		"packages/economics/broker/model/check-yard-quote-enumeration.mts",
		"packages/economics/broker/model/check-yard-quote-search.mts",
		"scripts/checks/durable-topic-model.ts",
		"packages/runtime/core/model/check-topic-provisioning.mts",
		"packages/runtime/core/model/check-scheduler-outcome.mts",
		"packages/runtime/core/model/check-job-wit-host.mts",
		"packages/runtime/core/model/check-bindle-job-grants.mts",
		"packages/runtime/core/model/check-bindle-schedule-grants.mts",
		"packages/providers/runtime/rivet/model/check-scheduler-reservation.mts",
		"packages/providers/runtime/rivet/model/check-calendar-schedule.mts",
		"packages/providers/runtime/rivet/model/check-job-reservation.mts",
		"packages/providers/iac/alchemy-rivet/model/check-bindle-scheduler-mapping.mts",
		"packages/providers/iac/alchemy-rivet/model/check-bindle-job-mapping.mts",
		"packages/runtime/core/model/check-bindle-kv-grants.mts",
		"packages/runtime/core/model/check-bindle-kv-scope.mts",
		"packages/runtime/core/model/check-bindle-kv-startup.mts",
		"packages/runtime/core/model/check-messaging-scope-startup.mts",
		"packages/runtime/core/model/check-bindle-storage-startup.mts",
		"packages/runtime/core/model/check-bindle-external-scope.mts",
		"packages/runtime/core/model/check-websocket-sessions.mts",
		"packages/runtime/core/model/check-websocket-admission.mts",
		"packages/runtime/core/model/check-websocket-component-startup.mts",
		"packages/runtime/core/model/check-websocket-callback-outcome.mts",
		"packages/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts",
		"packages/runtime/core/model/check-bindle-bucket-objects.mts",
		"packages/runtime/core/model/check-queue-input-outcome.mts",
		"packages/runtime/core/model/check-topic-interface-outcome.mts",
		"packages/runtime/core/model/check-object-wit-outcome.mts",
		"packages/runtime/core/model/check-websocket-close.mts",
		"packages/runtime/core/model/check-bindle-kv-timer.mts",
		"packages/runtime/core/model/check-messaging-operation-timer.mts",
		"packages/data/core/model/check-document-record-scope.mts",
		"packages/data/core/model/check-bindle-document-grants.mts",
		"packages/core/kernel/model/check-job-submission.mts",
		"packages/data/core/model/check-atomic-document-engine.mts",
		"packages/data/sqlite/model/check-sqlite-authority-capacity.mts",
		"packages/runtime/core/model/check-topic-journal.mts",
		"packages/runtime/core/model/check-atomic-topic-journal.mts",
		"packages/runtime/core/model/check-atomic-topic-dead-letter.mts",
		"packages/providers/iac/alchemy-rivet/model/check-rivet-document-binding.mts",
		"packages/providers/iac/alchemy-rivet/model/check-rivet-kv-binding.mts",
		"packages/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
		"packages/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
		"packages/providers/iac/alchemy-rivet/model/check-bindle-composed-mapping.mts",
		"packages/providers/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts",
		"packages/core/kernel/model/check-messaging-settlement.mts",
		"packages/core/kernel/model/check-notification-submission.mts",
		"packages/runtime/core/model/check-queue-grant-mapping.mts",
		"packages/runtime/core/model/check-queue-actor-capacity.mts",
		"packages/core/kernel/model/check-durable-queue.mts",
		"packages/core/kernel/model/check-atomic-queue-cas.mts",
		"packages/core/kernel/model/check-queue-compaction.mts",
		"packages/core/kernel/model/check-messaging-exhaustion.mts",
		"packages/providers/iac/alchemy/model/check-aws-topic-subscription-binding.mts",
		"packages/providers/iac/alchemy/model/check-aws-http-document-binding.mts",
		"packages/providers/iac/alchemy/model/check-aws-job-dependency.mts",
		"packages/providers/iac/alchemy/model/check-aws-batch-job-source.mts",
		"packages/providers/iac/alchemy/model/check-aws-batch-job-sources.mts",
		"packages/providers/iac/alchemy/model/check-aws-http-job-binding.mts",
		"packages/providers/iac/alchemy/model/check-dependency-groups.mts",
		"packages/providers/iac/alchemy/model/check-aws-document-retry.mts",
		"packages/providers/iac/alchemy/model/check-aws-http-topic-binding.mts",
		"packages/providers/iac/alchemy/model/check-aws-shared-topic-binding.mts",
		"packages/providers/iac/alchemy/model/check-aws-topic-component-routing.mts",
		"packages/runtime/core/model/check-topic-host-composition.mts",
		"packages/providers/iac/alchemy/model/check-aws-vite.mts",
		"packages/providers/iac/alchemy/model/check-aws-static-schedule.mts",
		"packages/providers/iac/alchemy/model/check-aws-crypto.mts",
		"packages/providers/iac/alchemy/model/check-aws-source-revalidation.mts",
		"packages/providers/iac/alchemy/model/check-runtime-effect-fence.mts",
		"packages/providers/iac/alchemy/model/check-aws-graph-capture.mts",
		"packages/providers/iac/alchemy/model/check-rivet-queue.mts",
		"packages/providers/iac/alchemy/model/check-rivet-kv.mts",
		"packages/providers/iac/alchemy/model/check-rivet-http-kv.mts",
		"packages/providers/iac/alchemy/model/check-rivet-http-queue.mts",
		"packages/providers/iac/alchemy/model/check-rivet-namespace.mts",
		"packages/providers/iac/alchemy/model/check-resource-lifecycle.mts",
		"packages/providers/iac/alchemy/model/check-cloudflare-grants.mts",
		"packages/providers/iac/alchemy/model/check-cloudflare-secret.mts",
		"packages/providers/iac/alchemy/model/check-cloudflare-schedule-binding.mts",
		"packages/providers/iac/alchemy/model/check-aws-rollout-strategy.mts",
		"packages/providers/iac/alchemy/model/check-cloudflare-container-mapping.mts",
		"packages/providers/cloud/cloudflare-yard/model/check-external-endpoint-binding.mts",
		"packages/providers/iac/alchemy/model/check-container-ports.mts",
		"packages/providers/iac/alchemy/model/check-existing-external.mts",
		"packages/providers/iac/alchemy/model/check-stack-inventory.mts",
		"packages/providers/iac/alchemy/model/check-stack-bindings.mts",
		"packages/providers/iac/alchemy/model/check-build-precedence.mts",
		"packages/providers/iac/alchemy-rivet/model/check-rivet-external-pool.mts",
		"packages/providers/iac/alchemy-rivet/model/check-rivet-mixed-pool.mts",
		"packages/manifest/provider/model/check-manifest-pricing-snapshot.mts",
	]) {
		assert.ok(existsSync(checker), `model file missing: ${checker}`);
		assert.ok(
			modelSteps?.some((step) =>
				asText(asObject(step)?.run)?.includes(checker),
			),
			checker,
		);
		assert.ok(modelScheduled(checker), `pricing-models lane: ${checker}`);
	}
	for (const step of modelSteps ?? []) {
		const command = asText(asObject(step)?.run) ?? "";
		for (const match of command.matchAll(
			/node --experimental-strip-types ((?:packages|scripts)\/[^\s]+\.(?:mts|ts))/gu,
		)) {
			const checker = match[1];
			assert.ok(
				checker && modelScheduled(checker),
				`pricing-models lane: ${checker}`,
			);
		}
	}
	const gateCommands = laneCommands(gate.script);
	assert.ok(
		gateCommands.includes(
			"node --experimental-strip-types --test scripts/test/pricing-workflow-model-trigger.test.ts",
		),
	);
	assert.ok(
		gateCommands.includes(
			"node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts",
		),
	);
	const gateTest = gateCommands.find((command) =>
		command.includes("pnpm exec turbo run build test"),
	);
	assert.ok(gateTest);
	const gateSuite = gateCommands.find((command) =>
		/pnpm exec turbo run test\s+--filter=@hobo\/iac-alchemy-rivet\s/u.test(
			command,
		),
	);
	assert.ok(gateSuite);
	assert.match(gateSuite, / -- "\$@"$/u);
	assert.ok(
		gateCommands.includes("rivet_suite test/rivet-composed-live.test.ts"),
	);
	assert.ok(
		gateCommands.includes(
			"rivet_suite --exclude=test/rivet-composed-live.test.ts",
		),
	);
	const filters = (command: string) =>
		command.split(/\s+/u).filter((word) => word.startsWith("--filter="));
	assert.deepEqual(
		new Set([...filters(gateTest), ...filters(gateSuite)]),
		new Set([...words].filter((word) => word.startsWith("--filter="))),
	);
	assert.ok(gateTest.startsWith("HOBO_TEST_TIMEOUT=120000 "));
	assert.ok(gateSuite.startsWith("HOBO_TEST_TIMEOUT=120000 "));
	assert.ok(
		gateCommands.includes("pnpm --filter @hobo/runtime-wit run wit:check"),
	);
	const gatePrerequisites = gateCommands.findIndex(
		(command) =>
			command.includes("turbo run build") &&
			command.includes("--filter=@hobo/bindles") &&
			command.includes("--filter=@hobo/runtime-local"),
	);
	const gateIntegration = gateCommands.findIndex((command) =>
		command.includes("test/iac-alchemy-integration.test.ts"),
	);
	assert.ok(gatePrerequisites >= 0 && gatePrerequisites < gateIntegration);
	assert.equal(gate.needs.install, true);
	assert.equal(models.needs.java, true);
	assert.ok(
		models.script.includes(
			'export JAVA_TOOL_OPTIONS="-XX:ActiveProcessorCount=2 -Djava.io.tmpdir=\\"$LANE_TMP\\""\n',
		),
	);
	assert.equal(emulator.needs.docker, true);
	assert.equal(emulator.needs.install, true);
	const emulatorCommands = laneCommands(emulator.script);
	const emulatorBuild = emulatorCommands.findIndex((command) =>
		command.startsWith("pnpm exec turbo run build"),
	);
	const emulatorTest = emulatorCommands.indexOf(
		"pnpm --filter @hobo/yard-aws run test:aws-emulator",
	);
	assert.ok(emulatorBuild >= 0 && emulatorTest > emulatorBuild);
	assert.ok(
		emulatorCommands[emulatorBuild]?.includes("--filter=@hobo/yard-cloudflare"),
	);
	const laneStorageTypecheck = emulatorCommands.findIndex((command) =>
		command.includes(
			"tsc --noEmit -p packages/providers/cloud/cloudflare-yard/tsconfig.cloudflare-storage-tests.json",
		),
	);
	const firstCloudflareSuite = emulatorCommands.findIndex((command) =>
		command.includes("packages/providers/cloud/cloudflare-yard/test/"),
	);
	assert.ok(
		laneStorageTypecheck > emulatorBuild &&
			laneStorageTypecheck < firstCloudflareSuite,
	);
	for (const file of simulatorFiles)
		assert.ok(
			emulatorCommands.findIndex((command) => command.includes(file)) >
				emulatorBuild,
			`${file} must run after dependencies build`,
		);
	const containerIndex = emulatorCommands.findIndex((command) =>
		command.includes("cloudflare-container-workerd.test.ts"),
	);
	assert.ok(
		emulatorCommands[containerIndex]?.includes(
			"HOBO_CLOUDFLARE_CONTAINER_EMULATOR=1",
		),
	);
	const containerImages = (simulatorSteps ?? []).flatMap((step) =>
		(asText(asObject(step)?.run) ?? "")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.startsWith("docker pull ")),
	);
	assert.equal(containerImages.length, 2);
	for (const image of containerImages) {
		const pull = emulatorCommands.findIndex((command) => command === image);
		assert.ok(
			pull > emulatorBuild && pull < containerIndex,
			`${image} must be pulled before the container test`,
		);
	}
});

it("runs the core provider-boundary check when source or workspace dependencies change", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const events = asObject(workflow.on);
	const pushPatterns = asList(asObject(events?.push)?.paths)?.map(asText);
	assert.ok(pushPatterns?.every((pattern) => pattern !== undefined));
	for (const patterns of [
		pushPatterns as string[],
		...pricingLanes.map((lane) => [...lane.paths]),
	]) {
		for (const path of [
			"packages/testing/core/src/json.ts",
			"packages/manifest/trust/package.json",
			"packages/economics/broker/src/iac-target.ts",
			"packages/economics/backend-routing/src/index.ts",
			"apps/cli/package.json",
			"tools/schema-tools/package.json",
			"examples/durable-agent/package.json",
			"apps/site/package.json",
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
	assert.ok(
		laneCommands(pricingLanes[0]?.script ?? "").includes(
			"node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts",
		),
	);
});

it("runs each bounded pricing model command only once", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const jobs = asObject(workflow.jobs);
	const job = asObject(jobs?.["pricing-models"]);
	const steps = asList(job?.steps);
	assert.ok(steps);
	const commands = steps.flatMap((step) => {
		const run = asText(asObject(step)?.run);
		return (
			run
				?.split("\n")
				.map((line) => line.trim())
				.filter(
					(line) =>
						line.startsWith("node --experimental-strip-types ") &&
						line.includes("/model/"),
				) ?? []
		);
	});
	assert.ok(commands.length > 0);
	assert.equal(new Set(commands).size, commands.length);
	const lane = pricingLanes[1]?.script;
	assert.ok(lane);
	const modelBlock = /models=\(\n([\s\S]*?)\n\)/u.exec(lane)?.[1];
	assert.ok(modelBlock);
	const laneModels = modelBlock
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	assert.ok(laneModels.length > 0);
	assert.equal(new Set(laneModels).size, laneModels.length);
});

it("runs every pricing model in exactly one configured lane shard", () => {
	const lane = pricingLanes[1];
	assert.ok(lane?.shards && lane.shards > 1);
	const block = /models=\(\n([\s\S]*?)\n\)/u.exec(lane.script)?.[1];
	assert.ok(block);
	const models = block
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const temp = mkdtempSync(join(tmpdir(), "hobo-pricing-lane-"));
	try {
		const log = join(temp, "commands");
		const curlLog = join(temp, "curl-log");
		writeFileSync(
			join(temp, "curl"),
			'#!/bin/sh\nprintf "called\\n" >> "$HOBO_TEST_CURL_LOG"\n',
			{ mode: 0o755 },
		);
		writeFileSync(
			join(temp, "node"),
			'#!/bin/sh\nprintf "%s\\t%s\\n" "$JAVA_TOOL_OPTIONS" "$*" >> "$HOBO_TEST_LANE_LOG"\n',
			{ mode: 0o755 },
		);
		for (const [shard, total] of [
			["-1", "8"],
			["8", "8"],
			["0", "0"],
			["x", "8"],
			["0", "17"],
			["0", "65"],
			["01", "8"],
		]) {
			const result = spawnSync("bash", ["scripts/ci/lanes/pricing-models.sh"], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${temp}${delimiter}${process.env.PATH ?? ""}`,
					LANE_TMP: temp,
					LANE_SHARD: shard,
					LANE_SHARDS: total,
					HOBO_TEST_LANE_LOG: log,
					HOBO_TEST_CURL_LOG: curlLog,
				},
			});
			assert.equal(result.status, 1, `${shard}/${total}`);
			assert.match(result.stderr, /canonical shard index/u);
		}
		assert.equal(existsSync(curlLog), false);
		for (let shard = 0; shard < lane.shards; shard++) {
			const shardTemp = join(temp, `shard ${shard}`);
			mkdirSync(shardTemp);
			const result = spawnSync("bash", ["scripts/ci/lanes/pricing-models.sh"], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${temp}${delimiter}${process.env.PATH ?? ""}`,
					LANE_TMP: shardTemp,
					LANE_SHARD: String(shard),
					LANE_SHARDS: String(lane.shards),
					HOBO_TEST_LANE_LOG: log,
					HOBO_TEST_CURL_LOG: curlLog,
				},
			});
			assert.equal(result.status, 0, result.stderr);
		}
		const records = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((record) => {
				const [options, command] = record.split("\t");
				assert.ok(options && command);
				return { options, command };
			});
		assert.equal(
			records.filter(
				({ options, command }) =>
					options ===
						`-XX:ActiveProcessorCount=2 -Djava.io.tmpdir="${join(temp, "shard 0")}"` &&
					command.includes("scripts/test/bounded-tlc.test.ts"),
			).length,
			1,
		);
		for (const [index, model] of models.entries()) {
			const options = `-XX:ActiveProcessorCount=2 -Djava.io.tmpdir="${join(temp, `shard ${index % lane.shards}`)}"`;
			assert.equal(
				records.filter(
					(record) =>
						record.options === options &&
						record.command === `--experimental-strip-types ${model}`,
				).length,
				1,
				model,
			);
		}
		assert.equal(records.length, models.length + 1);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
