import {
	type ClaimCommand,
	type ClaimCoordinatorState,
	cleanupRequests,
	type GuestLeaseCleanupRequest,
} from "@hobo/claims";
import { DEFAULT_TENANT, type YardRuntime } from "@hobo/commands";
import { collectStream } from "@hobo/control-plane";
import type { DurableEventStore, EventPosition } from "@hobo-labs/core";
import {
	applyClaimCommand,
	CLAIM_COMMAND_EVENT,
	CLAIM_FACT_PREFIX,
	claimStreamFor,
	isStaleClaimWrite,
	loadClaimState,
} from "./claim-plane.js";

export const TRIAL_CLEANUP_STARTED = "trial.CleanupStarted";
export const TRIAL_CLEANUP_RECORDED = "trial.CleanupRecorded";

const REMOVAL_TIMEOUT_MS = 30_000;
const RETRY_AFTER_MS = 900_000;
const RECORD_ATTEMPTS = 5;
const CONCURRENT_TRIALS = 8;
const REMOVAL_BUDGET_MS = 60_000;

export type TrialResource = GuestLeaseCleanupRequest & {
	readonly providerId: string;
	readonly provisioningKey: string;
};

export type TrialResourceRemover = (
	resource: TrialResource,
	signal: AbortSignal,
) => Promise<"removed" | "gone" | "claimed">;

export type TrialCleanupOutcome = {
	readonly subjectRef: string;
	readonly provisioningKey: string;
	readonly outcome: "removed" | "claimed" | "held" | "failed" | "unsupported";
	readonly reason: string;
};

type Settled = Pick<TrialCleanupOutcome, "outcome" | "reason">;

export type TrialSweepReport = { readonly deploymentRef: string } & (
	| TrialCleanupOutcome
	| { readonly error: string }
);

export type TrialSweepInput = {
	readonly runtime: YardRuntime;
	readonly now: () => number;
	readonly removers: Readonly<Record<string, TrialResourceRemover>>;
	readonly signal?: AbortSignal;
	readonly report: (report: TrialSweepReport) => void;
};

const trialCleanupStreamFor = (deploymentRef: string) =>
	`trial-cleanup:${deploymentRef}`;

function readsAllStreams(
	store: YardRuntime["store"],
): store is DurableEventStore {
	return "readAll" in store;
}

async function trialDeployments({ store }: YardRuntime) {
	if (!readsAllStreams(store))
		throw new Error("this event store cannot list trials");
	const prefix = claimStreamFor("");
	const deployments = new Set<string>();
	let after: EventPosition | undefined;
	for (;;) {
		const start = after;
		for await (const { event, position } of store.readAll({
			filter: { type: `${CLAIM_FACT_PREFIX}GuestLeaseReserved` },
			...(start !== undefined ? { after: start } : undefined),
		})) {
			after = position;
			if (event.streamId.startsWith(prefix))
				deployments.add(event.streamId.slice(prefix.length));
		}
		if (after === start) return deployments;
	}
}

function errorCode<T>(error: T): string {
	if (!(error instanceof Error)) return "UNKNOWN";
	const code = "code" in error ? String(error.code) : "";
	return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(code) ? code : error.name;
}

async function requestedResources(
	runtime: YardRuntime,
	state: ClaimCoordinatorState,
): Promise<readonly TrialResource[]> {
	const requests = cleanupRequests(state);
	if (requests.length === 0) return [];
	const provisioned = new Map<
		string,
		Extract<ClaimCommand, { kind: "RecordProvisionedSubject" }>
	>();
	for (const envelope of await collectStream(
		runtime.store,
		claimStreamFor(state.deploymentRef),
	)) {
		if (envelope.type !== CLAIM_COMMAND_EVENT) continue;
		const { command } = envelope.data as { command: ClaimCommand };
		if (
			command.kind === "RecordProvisionedSubject" &&
			!provisioned.has(command.idempotencyKey)
		)
			provisioned.set(command.idempotencyKey, command);
	}
	return requests.flatMap((request) =>
		[...provisioned.values()]
			.filter(({ subjectRef }) => subjectRef === request.subjectRef)
			.map(({ providerId, idempotencyKey }) => ({
				...request,
				providerId,
				provisioningKey: idempotencyKey,
			})),
	);
}

async function dueResources(
	{ runtime, now }: TrialSweepInput,
	deploymentRef: string,
) {
	const nowMs = now();
	const { state } = await loadClaimState(runtime, deploymentRef, nowMs);
	return (await requestedResources(runtime, state)).filter(
		({ dueAt }) => dueAt === undefined || dueAt <= nowMs,
	);
}

async function cleanupHistory(runtime: YardRuntime, deploymentRef: string) {
	const envelopes = await collectStream(
		runtime.store,
		trialCleanupStreamFor(deploymentRef),
	);
	const outcomes = new Map<string, TrialCleanupOutcome>();
	const nextAttempts = new Map<string, number>();
	for (const { type, data } of envelopes) {
		if (type === TRIAL_CLEANUP_RECORDED) {
			const outcome = data as TrialCleanupOutcome;
			if (outcomes.get(outcome.provisioningKey)?.outcome !== "removed")
				outcomes.set(outcome.provisioningKey, outcome);
		}
		if (type === TRIAL_CLEANUP_STARTED) {
			const { provisioningKey, retryAt } = data as {
				provisioningKey: string;
				retryAt: number;
			};
			nextAttempts.set(provisioningKey, retryAt);
		}
	}
	return { outcomes, nextAttempts, seq: envelopes.length };
}

export async function trialCleanupStatus(
	runtime: YardRuntime,
	state: ClaimCoordinatorState,
) {
	const [resources, { outcomes }] = await Promise.all([
		requestedResources(runtime, state),
		cleanupHistory(runtime, state.deploymentRef),
	]);
	return resources.map(({ subjectRef, provisioningKey }) => {
		const recorded = outcomes.get(provisioningKey);
		return {
			subjectRef,
			outcome: recorded?.outcome ?? ("pending" as const),
			...(recorded !== undefined ? { reason: recorded.reason } : undefined),
		};
	});
}

async function record(
	{ store }: YardRuntime,
	deploymentRef: string,
	event: Parameters<YardRuntime["store"]["append"]>[1][number],
): Promise<void> {
	for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt += 1) {
		const { length } = await collectStream(
			store,
			trialCleanupStreamFor(deploymentRef),
		);
		if (await appendAt(store, deploymentRef, length, event)) return;
	}
	throw new Error("the cleanup outcome could not be recorded");
}

async function appendAt(
	store: YardRuntime["store"],
	deploymentRef: string,
	expectedSeq: number,
	event: Parameters<YardRuntime["store"]["append"]>[1][number],
): Promise<boolean> {
	try {
		await store.append(trialCleanupStreamFor(deploymentRef), [event], {
			expectedSeq,
			actor: { kind: "service", id: "hobo.trial-sweep" },
			tenant: DEFAULT_TENANT,
		});
		return true;
	} catch (error) {
		if (isStaleClaimWrite(error)) return false;
		throw error;
	}
}

async function removeUnclaimed(
	remover: TrialResourceRemover,
	resource: TrialResource,
	stop: AbortSignal | undefined,
): Promise<Settled | undefined> {
	const deadline = AbortSignal.timeout(REMOVAL_TIMEOUT_MS);
	const signal =
		stop === undefined ? deadline : AbortSignal.any([stop, deadline]);
	let abort = () => {};
	try {
		signal.throwIfAborted();
		const aborted = new Promise<never>((_, reject) => {
			abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
		});
		const result = await Promise.race([remover(resource, signal), aborted]);
		return result === "claimed"
			? { outcome: "claimed", reason: "the provider reports it claimed" }
			: {
					outcome: "removed",
					reason:
						result === "gone"
							? "the provider no longer has it"
							: "the provider removed it",
				};
	} catch (error) {
		if (stop?.aborted) return undefined;
		return {
			outcome: "failed",
			reason: `the ${resource.providerId} removal failed (${errorCode(error)})`,
		};
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

function claimItemsFor(state: ClaimCoordinatorState, subjectRef: string) {
	return (state.bundle?.items ?? []).filter(
		(item) => item.subjectRef === subjectRef,
	);
}

async function recordProviderClaim(
	{ runtime, now }: TrialSweepInput,
	deploymentRef: string,
	subjectRef: string,
): Promise<void> {
	for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt += 1) {
		const snapshot = await loadClaimState(runtime, deploymentRef, now());
		const item = claimItemsFor(snapshot.state, subjectRef).find(
			({ providerReportedClaim }) => providerReportedClaim !== true,
		);
		if (item === undefined) return;
		try {
			await applyClaimCommand(runtime, snapshot, {
				kind: "ObserveClaimItem",
				itemId: item.id,
				observedStatus: "claimed",
				at: now(),
			});
		} catch (error) {
			if (!isStaleClaimWrite(error)) throw error;
		}
	}
	throw new Error("the provider's claim could not be recorded");
}

async function settle(
	input: TrialSweepInput,
	deploymentRef: string,
	resource: TrialResource,
): Promise<TrialCleanupOutcome | undefined> {
	const { runtime, now, removers, signal } = input;
	const { subjectRef, provisioningKey } = resource;
	const history = await cleanupHistory(runtime, deploymentRef);
	const last = history.outcomes.get(provisioningKey);
	if (
		last?.outcome === "removed" ||
		now() < (history.nextAttempts.get(provisioningKey) ?? 0)
	)
		return undefined;
	const settledAs = (settled: Settled) =>
		last?.outcome === settled.outcome && last.reason === settled.reason
			? undefined
			: { subjectRef, provisioningKey, ...settled };
	const remover = removers[resource.providerId];
	if (resource.cleanupPolicy !== "delete" || remover === undefined) {
		const outcome = settledAs(
			resource.cleanupPolicy !== "delete"
				? {
						outcome: "held",
						reason: `the ${resource.cleanupPolicy} policy does not let HoBo delete it`,
					}
				: {
						outcome: "unsupported",
						reason: `HoBo cannot remove ${resource.providerId} trial resources yet; confirm at the provider that nobody claimed it before removing it there`,
					},
		);
		return outcome !== undefined &&
			(await appendAt(runtime.store, deploymentRef, history.seq, {
				type: TRIAL_CLEANUP_RECORDED,
				data: outcome,
			}))
			? outcome
			: undefined;
	}
	if (last?.outcome === "claimed") {
		const { state } = await loadClaimState(runtime, deploymentRef, now());
		if (claimItemsFor(state, subjectRef).length === 0) return undefined;
	}
	if (signal?.aborted) return undefined;
	const reserved = await appendAt(runtime.store, deploymentRef, history.seq, {
		type: TRIAL_CLEANUP_STARTED,
		data: { provisioningKey, retryAt: now() + RETRY_AFTER_MS },
	});
	if (!reserved) return undefined;
	const current = (await dueResources(input, deploymentRef)).find(
		(candidate) => candidate.provisioningKey === provisioningKey,
	);
	if (current === undefined) return undefined;
	const settled = await removeUnclaimed(remover, current, signal);
	if (settled === undefined) return undefined;
	if (settled.outcome === "claimed")
		await recordProviderClaim(input, deploymentRef, subjectRef);
	const outcome = settledAs(settled);
	if (outcome !== undefined)
		await record(runtime, deploymentRef, {
			type: TRIAL_CLEANUP_RECORDED,
			data: outcome,
		});
	return outcome;
}

async function sweepTrial(
	input: TrialSweepInput,
	deploymentRef: string,
	canContinue: () => boolean,
): Promise<void> {
	for (const resource of await dueResources(input, deploymentRef)) {
		if (!canContinue()) return;
		try {
			const outcome = await settle(input, deploymentRef, resource);
			if (outcome !== undefined) input.report({ deploymentRef, ...outcome });
		} catch (error) {
			input.report({
				deploymentRef,
				subjectRef: resource.subjectRef,
				provisioningKey: resource.provisioningKey,
				outcome: "failed",
				reason: `the cleanup could not be completed or recorded (${errorCode(error)})`,
			});
		}
	}
}

export async function sweepTrials(input: TrialSweepInput): Promise<void> {
	const { runtime, now, signal, report } = input;
	const readable: string[] = [];
	for (const deploymentRef of await trialDeployments(runtime)) {
		if (signal?.aborted) return;
		try {
			await loadClaimState(runtime, deploymentRef, now());
			readable.push(deploymentRef);
		} catch (error) {
			report({ deploymentRef, error: errorCode(error) });
		}
	}
	const removalsEndAt = now() + REMOVAL_BUDGET_MS;
	const canContinue = () => !signal?.aborted && now() < removalsEndAt;
	const remaining = readable.values();
	await Promise.all(
		Array.from({ length: CONCURRENT_TRIALS }, async () => {
			for (const deploymentRef of remaining) {
				if (!canContinue()) return;
				try {
					await sweepTrial(input, deploymentRef, canContinue);
				} catch (error) {
					report({ deploymentRef, error: errorCode(error) });
				}
			}
		}),
	);
}
