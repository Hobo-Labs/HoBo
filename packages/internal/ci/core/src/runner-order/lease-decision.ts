import { create } from "@bufbuild/protobuf";
import type { Lease } from "../_generated/ci_pb.js";
import {
	type RunnerRouteEvent,
	RunnerRouteEventSchema,
} from "../_generated/relay_job_pb.js";
import {
	RunnerRouteDecisionSchema,
	RunnerRouteRequestSchema,
	type RunnerRouteSkip,
} from "../_generated/runner_route_pb.js";
import { defineRunnerRouteEvent, type ParsedRelayRecord } from "./relay-job.js";

export type ReservedLease = Readonly<{
	lease: Lease;
	passedOver: readonly RunnerRouteSkip[];
}>;

export type LeaseObserver = (reserved: ReservedLease) => Promise<void> | void;

export function announceLease(
	observe: LeaseObserver | undefined,
	reserved: ReservedLease,
): void {
	if (!observe) return;
	void (async () => observe(reserved))().catch(() => undefined);
}

export function leaseRouteEvent(
	{ lease, passedOver }: ReservedLease,
	node: string,
): ParsedRelayRecord<RunnerRouteEvent> {
	return defineRunnerRouteEvent(
		create(RunnerRouteEventSchema, {
			type: "runner.route.Decided",
			accountId: lease.accountId,
			atMs: Date.parse(lease.createdAt),
			request: create(RunnerRouteRequestSchema, {
				repository: lease.repository,
				runId: BigInt(lease.originalRunId),
				runAttempt: lease.runAttempt,
				job: lease.jobName,
			}),
			decision: create(RunnerRouteDecisionSchema, {
				outcome: "routed",
				runner: lease.runsOn,
				step: lease.provider,
				skipped: [...passedOver],
			}),
			mode: "lease",
			node,
			jobId: lease.id,
		}),
	);
}
