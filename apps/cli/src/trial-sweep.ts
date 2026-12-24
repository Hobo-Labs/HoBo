import { setImmediate as nextTurn } from "node:timers/promises";
import {
	type ClaimCommand,
	type ClaimCoordinatorState,
	type ClaimItem,
	cleanupRequests,
	type GuestLeaseCleanupRequest,
} from "@hobo/claims";
import { DEFAULT_TENANT } from "@hobo/commands";
import { collectStream } from "@hobo/control-plane";
import type { DurableEventStore, EventPosition } from "@hobo-labs/core";
import {
	applyClaimCommand,
	CLAIM_COMMAND_EVENT,
	CLAIM_FACT_PREFIX,
	type ClaimRuntime,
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
	readonly neededByOwner: boolean;
	readonly usedBy: readonly string[];
};

export type TrialResourceRemover = (
	resource: TrialResource,
	signal: AbortSignal,
) => Promise<"removed" | "gone" | "claimed">;

export type TrialCleanupOutcome = {
	readonly subjectRef: string;
	readonly provisioningKey: string;
	readonly outcome:
		| "removed"
		| "gone"
		| "claimed"
		| "held"
		| "failed"
		| "unsupported";
	readonly reason: string;
};

type Settled = Pick<TrialCleanupOutcome, "outcome" | "reason">;

export type TrialSweepReport = { readonly deploymentRef: string } & (
	| TrialCleanupOutcome
	| { readonly error: string }
);

export type TrialSweepInput = {
	readonly runtime: ClaimRuntime;
	readonly now: () => number;
	readonly removers: Readonly<Record<string, TrialResourceRemover>>;
	readonly signal?: AbortSignal;
	readonly report: (report: TrialSweepReport) => void;
};

const trialCleanupStreamFor = (deploymentRef: string) =>
	`trial-cleanup:${deploymentRef}`;

function readsAllStreams(
	store: ClaimRuntime["store"],
): store is DurableEventStore {
	return "readAll" in store;
}

async function trialDeployments({ store }: ClaimRuntime) {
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

const SIBLING_CLAIMED =
	"another copy of this resource is claimed; check at the provider whether this one is still needed";

function linkedToOwned(
	{ bundle }: ClaimCoordinatorState,
	unowned: ReadonlySet<string>,
): ReadonlySet<string> {
	if (bundle === undefined) return new Set();
	const isOwned = ({ subjectRef }: ClaimItem) => !unowned.has(subjectRef);
	const linked = new Set(bundle.items.filter(isOwned).map(({ id }) => id));
	let size: number;
	do {
		size = linked.size;
		for (const { fromItemId, toItemId } of bundle.dependencyEdges)
			if (linked.has(fromItemId) || linked.has(toItemId))
				linked.add(fromItemId).add(toItemId);
	} while (linked.size > size);
	return new Set(
		bundle.items
			.filter(({ id }) => linked.has(id))
			.map(({ subjectRef }) => subjectRef),
	);
}

async function requestedResources(
	runtime: ClaimRuntime,
	state: ClaimCoordinatorState,
): Promise<readonly TrialResource[]> {
	const requests = cleanupRequests(state);
	if (requests.length === 0) return [];
	const linked = linkedToOwned(
		state,
		new Set(requests.map(({ subjectRef }) => subjectRef)),
	);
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
	const usersOf = (subjectRef: string) => {
		const { items = [], dependencyEdges = [] } = state.bundle ?? {};
		const subjectOf = new Map(items.map((item) => [item.id, item.subjectRef]));
		const users = new Set(
			dependencyEdges
				.filter(({ toItemId }) => subjectOf.get(toItemId) === subjectRef)
				.map(({ fromItemId }) => subjectOf.get(fromItemId)),
		);
		return [...provisioned.values()]
			.filter((user) => users.has(user.subjectRef))
			.map((user) => user.idempotencyKey);
	};
	return requests.flatMap((request) =>
		[...provisioned.values()]
			.filter(({ subjectRef }) => subjectRef === request.subjectRef)
			.map(({ providerId, idempotencyKey }) => ({
				...request,
				providerId,
				provisioningKey: idempotencyKey,
				neededByOwner: linked.has(request.subjectRef),
				usedBy: usersOf(request.subjectRef),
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

const isGone = (last: TrialCleanupOutcome | undefined) =>
	last?.outcome === "removed" || last?.outcome === "gone";

async function cleanupHistory(runtime: ClaimRuntime, deploymentRef: string) {
	const envelopes = await collectStream(
		runtime.store,
		trialCleanupStreamFor(deploymentRef),
	);
	const outcomes = new Map<string, TrialCleanupOutcome>();
	const nextAttempts = new Map<string, number>();
	for (const { type, data } of envelopes) {
		if (type === TRIAL_CLEANUP_RECORDED) {
			const outcome = data as TrialCleanupOutcome;
			if (!isGone(outcomes.get(outcome.provisioningKey)))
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
	runtime: ClaimRuntime,
	state: ClaimCoordinatorState,
) {
	const [resources, { outcomes }] = await Promise.all([
		requestedResources(runtime, state),
		cleanupHistory(runtime, state.deploymentRef),
	]);
	const requested = new Set(resources.map((entry) => entry.provisioningKey));
	const copies = [...outcomes.values()].filter(
		({ provisioningKey, reason }) =>
			reason === SIBLING_CLAIMED && !requested.has(provisioningKey),
	);
	return [...resources, ...copies].map(({ subjectRef, provisioningKey }) => {
		const recorded = outcomes.get(provisioningKey);
		return {
			subjectRef,
			outcome: recorded?.outcome ?? ("pending" as const),
			...(recorded !== undefined ? { reason: recorded.reason } : undefined),
		};
	});
}

const OUTCOME_LABELS = [
	["removed", "removed"],
	["gone", "not found at the provider"],
	["pending", "waiting"],
	["claimed", "claimed at the provider"],
	["held", "held"],
	["failed", "failed"],
	["unsupported", "to check at the provider"],
] as const;

export function trialCleanupSummary(
	status: Awaited<ReturnType<typeof trialCleanupStatus>>,
): string {
	return OUTCOME_LABELS.map(([outcome, label]) => {
		const total = status.filter((entry) => entry.outcome === outcome).length;
		return total === 0 ? "" : `${total} ${label}`;
	})
		.filter((part) => part !== "")
		.join(", ");
}

async function record(
	{ store }: ClaimRuntime,
	deploymentRef: string,
	event: Parameters<ClaimRuntime["store"]["append"]>[1][number],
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
	store: ClaimRuntime["store"],
	deploymentRef: string,
	expectedSeq: number,
	event: Parameters<ClaimRuntime["store"]["append"]>[1][number],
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
			: result === "gone"
				? {
						outcome: "gone",
						reason:
							"the provider does not find it; it was deleted or its owner moved it",
					}
				: { outcome: "removed", reason: "the provider removed it" };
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

function holdReason(
	{ cleanupPolicy, neededByOwner, usedBy }: TrialResource,
	outcomes: ReadonlyMap<string, TrialCleanupOutcome>,
) {
	if (cleanupPolicy !== "delete")
		return `the ${cleanupPolicy} policy does not let HoBo delete it`;
	if (neededByOwner)
		return "a resource its owner kept is linked to it; finish its transfer or remove it at the provider";
	return usedBy.some((key) => outcomes.get(key)?.outcome !== "removed")
		? "a resource that uses it is not confirmed as removed"
		: undefined;
}

async function reportCopies(
	{ runtime, report }: TrialSweepInput,
	deploymentRef: string,
	resources: readonly TrialResource[],
	claimed: TrialResource,
): Promise<void> {
	const { outcomes } = await cleanupHistory(runtime, deploymentRef);
	for (const { subjectRef, provisioningKey } of resources) {
		if (
			subjectRef !== claimed.subjectRef ||
			provisioningKey === claimed.provisioningKey ||
			isGone(outcomes.get(provisioningKey))
		)
			continue;
		const outcome: TrialCleanupOutcome = {
			subjectRef,
			provisioningKey,
			outcome: "unsupported",
			reason: SIBLING_CLAIMED,
		};
		await record(runtime, deploymentRef, {
			type: TRIAL_CLEANUP_RECORDED,
			data: outcome,
		});
		report({ deploymentRef, ...outcome });
	}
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
	if (isGone(last) || now() < (history.nextAttempts.get(provisioningKey) ?? 0))
		return undefined;
	const settledAs = (settled: Settled) =>
		last?.outcome === settled.outcome && last.reason === settled.reason
			? undefined
			: { subjectRef, provisioningKey, ...settled };
	if (last?.outcome === "claimed") {
		const { state } = await loadClaimState(runtime, deploymentRef, now());
		if (claimItemsFor(state, subjectRef).length === 0) return undefined;
	}
	const remover = removers[resource.providerId];
	const heldBecause = holdReason(resource, history.outcomes);
	if (heldBecause !== undefined || remover === undefined) {
		const outcome = settledAs(
			heldBecause !== undefined
				? { outcome: "held", reason: heldBecause }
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
	if (signal?.aborted) return undefined;
	const reserved = await appendAt(runtime.store, deploymentRef, history.seq, {
		type: TRIAL_CLEANUP_STARTED,
		data: { provisioningKey, retryAt: now() + RETRY_AFTER_MS },
	});
	if (!reserved) return undefined;
	const current = (await dueResources(input, deploymentRef)).find(
		(candidate) => candidate.provisioningKey === provisioningKey,
	);
	if (
		current === undefined ||
		holdReason(current, history.outcomes) !== undefined
	)
		return undefined;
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
	const resources = await dueResources(input, deploymentRef);
	for (const resource of resources) {
		if (!canContinue()) return;
		try {
			const outcome = await settle(input, deploymentRef, resource);
			if (outcome === undefined) continue;
			input.report({ deploymentRef, ...outcome });
			if (outcome.outcome === "claimed")
				await reportCopies(input, deploymentRef, resources, resource);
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

export function sweepOneTrial(
	input: TrialSweepInput,
	deploymentRef: string,
): Promise<void> {
	return sweepTrial(input, deploymentRef, () => !input.signal?.aborted);
}

export async function sweepTrials(input: TrialSweepInput): Promise<void> {
	const { runtime, now, signal, report } = input;
	const readable: string[] = [];
	for (const deploymentRef of await trialDeployments(runtime)) {
		await nextTurn();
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
	const first = Math.floor(Math.random() * readable.length);
	const remaining = [
		...readable.slice(first),
		...readable.slice(0, first),
	].values();
	await Promise.all(
		Array.from({ length: CONCURRENT_TRIALS }, async () => {
			for (const deploymentRef of remaining) {
				await nextTurn();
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
