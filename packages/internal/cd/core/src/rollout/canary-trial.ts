import type { DurableEventStore, PrincipalRef } from "@hobo/core";
import { isFresh } from "@hobo/core/freshness";
import {
	checkCanaryTrialDurationMs,
	checkCanaryTrialRecord,
} from "../_generated/cue/canary_trial/parse.js";
import type {
	CanaryTrialMode,
	CanaryTrialRecord,
	CanaryTrialState,
} from "../_generated/cue/canary_trial/types.js";
import type {
	BuildId,
	CampId,
	CdContext,
	DesiredStateReader,
	PromotionId,
	ReconcilerLease,
	RolloutId,
	RolloutTrials,
	SetId,
} from "../ports.js";
import {
	canonicalJson,
	readStream,
	sha256Hex,
	toJsonValue,
} from "../promotion/journal.js";
import type { createDeliveryAdvisor } from "./advisor.js";
import {
	CANARY_TRIAL_PERCENT,
	CANARY_TRIAL_SETTLE_MS,
} from "./orchestrator.js";

export type { CanaryTrialMode, CanaryTrialRecord };

export const CANARY_TRIAL_EVENT = "cd.CanaryTrialRecorded";
export const CANARY_TRIAL_COOLDOWN_MS = 900_000;
export const CANARY_TRIAL_CONFIRM_MS = 300_000;
const MAX_GRANT_MS = 3_600_000;
const MAX_ADVICE_MS = 60_000;
const MEASUREMENT_FRESH_MS = 30_000;
const MIN_REQUESTS = 100;

type Advice = Awaited<ReturnType<ReturnType<typeof createDeliveryAdvisor>>>;

export type CanaryTrialRoute = Readonly<{
	campId: CampId;
	rolloutId: RolloutId;
	buildId: BuildId;
	current: SetId;
	predecessor: SetId;
}>;

export type CanaryTrialSubject = CanaryTrialRoute &
	Readonly<{ promotionId: PromotionId; exposedAtMs: number }>;

export type CanaryMeasurement = Readonly<{
	source: string;
	fromMs: number;
	atMs: number;
	candidatePercent: number;
	requests: number;
}>;

export type CanaryTrialGrantRequest = Readonly<{
	mode: Exclude<CanaryTrialMode, "shadow">;
	scope: string;
	incident: string;
	evidence?: string;
	subject: CanaryTrialSubject;
}>;

export type CanaryTrialGrant = Readonly<{
	id: string;
	owner: string;
	mode: Exclude<CanaryTrialMode, "shadow">;
	scope: string;
	issuedAtMs: number;
	expiresAtMs: number;
}>;

export type CanaryTrialOptions = Readonly<{
	campId: CampId;
	environment: string;
	agent: PrincipalRef;
	operator: string;
	observer: string;
	policyDigest: string;
	mode: CanaryTrialMode;
	durationMs: number;
	advise(subject: CanaryTrialSubject, ctx: CdContext): Promise<Advice>;
	measure(
		input: Readonly<{
			route: CanaryTrialRoute;
			percent: number;
			sinceMs: number;
		}>,
		ctx: CdContext,
	): Promise<CanaryMeasurement | undefined>;
	authorize(
		request: CanaryTrialGrantRequest,
		ctx: CdContext,
	): Promise<CanaryTrialGrant | "denied" | undefined>;
}>;

export type CanaryTrialDeps = Readonly<{
	store: DurableEventStore;
	tenant: string;
	trials: RolloutTrials;
	desired: Pick<DesiredStateReader, "current" | "get">;
	lease(): ReconcilerLease | undefined;
	elapsed?(): number;
	onRecord?(record: CanaryTrialRecord): void;
}>;

export type CanaryTrialStatus =
	| "idle"
	| "no-lease"
	| "cooldown"
	| "halted"
	| "spent"
	| "unassessed"
	| "unmeasured"
	| "watching"
	| "shadow"
	| "awaiting-approval"
	| "denied"
	| CanaryTrialState;

const NEXT = {
	reserved: ["reduced", "abandoned", "superseded"],
	reduced: ["confirmed", "restoring", "superseded"],
	confirmed: ["restoring", "superseded"],
	restoring: ["restored", "escalated", "superseded"],
	restored: ["completed", "escalated", "superseded"],
	completed: [],
	escalated: [],
	superseded: [],
	abandoned: [],
} as const satisfies Record<CanaryTrialState, readonly CanaryTrialState[]>;

function following(state: CanaryTrialState): readonly CanaryTrialState[] {
	return NEXT[state];
}

export class CanaryTrialJournalError extends Error {
	readonly code = "canary-trial-journal-unsupported";
	constructor(streamId: string, seq: number) {
		super(
			`Unsupported canary trial record at ${streamId} sequence ${seq}. Preserve the journal and inspect an offline copy; trials stay off for this Camp.`,
		);
		this.name = "CanaryTrialJournalError";
	}
}

function hash(parts: readonly (string | number)[]): string {
	return sha256Hex(canonicalJson([...parts]));
}

export function canaryTrialStream(tenant: string, campId: string): string {
	return `cd.canary-trial/${hash([tenant, campId])}`;
}

function continues(prior: CanaryTrialRecord, next: CanaryTrialRecord): boolean {
	const fixed = ({
		state: _state,
		atMs: _at,
		verified: _verified,
		...attempt
	}: CanaryTrialRecord) => canonicalJson(toJsonValue(attempt));
	return (
		following(prior.state).includes(next.state) &&
		next.atMs >= prior.atMs &&
		fixed(prior) === fixed(next)
	);
}

function settled(record: CanaryTrialRecord): boolean {
	return following(record.state).length === 0;
}

export async function readCanaryTrials(
	store: DurableEventStore,
	tenant: string,
	campId: string,
): Promise<Readonly<{ seq: number; attempts: readonly CanaryTrialRecord[] }>> {
	const streamId = canaryTrialStream(tenant, campId);
	const attempts: CanaryTrialRecord[] = [];
	let seq = 0;
	for (const event of await readStream(store, streamId)) {
		const parsed = checkCanaryTrialRecord(toJsonValue(event.data));
		const prior = attempts.at(-1);
		const opens = !prior || settled(prior);
		if (
			!parsed.ok ||
			event.tenant !== tenant ||
			event.type !== CANARY_TRIAL_EVENT ||
			(opens
				? parsed.value.state !== "reserved" ||
					attempts.some(({ incident }) => incident === parsed.value.incident)
				: !continues(prior, parsed.value))
		)
			throw new CanaryTrialJournalError(streamId, event.seq);
		if (!opens) attempts.pop();
		attempts.push(parsed.value);
		seq = event.seq;
	}
	return { seq, attempts };
}

export function createCanaryTrial(
	options: CanaryTrialOptions,
	deps: CanaryTrialDeps,
) {
	const { campId, agent, operator, observer, mode, durationMs } = options;
	const { store, tenant, trials } = deps;
	if (
		options.environment !== "staging" ||
		!tenant ||
		!campId ||
		agent.kind !== "agent" ||
		new Set([agent.id, operator, observer]).size !== 3 ||
		!agent.id ||
		!operator ||
		!observer ||
		!checkCanaryTrialDurationMs(durationMs).ok ||
		!/^sha256:[a-f0-9]{64}$/.test(options.policyDigest)
	)
		throw new RangeError("Invalid canary trial binding");
	const streamId = canaryTrialStream(tenant, campId);
	const elapsed = deps.elapsed ?? (() => performance.now());
	let dispatching: string | undefined;
	let seen: Readonly<{ receipt: string; atMs: number }> | undefined;

	const read = () => readCanaryTrials(store, tenant, campId);

	async function record(
		seq: number,
		next: CanaryTrialRecord,
		ctx: CdContext,
	): Promise<number> {
		const lease = deps.lease();
		if (!lease) throw new Error("The Camp lease is not held.");
		const data = toJsonValue(next);
		if (!checkCanaryTrialRecord(data).ok)
			throw new Error("The canary trial record is not valid.");
		const { appended } = await store.append(
			streamId,
			[{ type: CANARY_TRIAL_EVENT, data }],
			{
				expectedSeq: seq,
				actor: ctx.principal,
				tenant,
				fenceToken: lease.fence,
			},
		);
		if (appended.length !== 1)
			throw new Error("The canary trial record was not journaled.");
		deps.onRecord?.(next);
		return seq + 1;
	}

	function measured(
		sample: CanaryMeasurement | undefined,
		percent: number,
		sinceMs: number,
		now: number,
	): sample is CanaryMeasurement {
		return (
			sample !== undefined &&
			sample.source === observer &&
			Number.isSafeInteger(sample.fromMs) &&
			sample.fromMs >= sinceMs &&
			sample.atMs > sample.fromMs &&
			isFresh(sample.atMs, now, MEASUREMENT_FRESH_MS, 0) &&
			sample.candidatePercent === percent &&
			Number.isSafeInteger(sample.requests) &&
			sample.requests >= MIN_REQUESTS
		);
	}

	async function subjectOf(): Promise<CanaryTrialSubject | undefined> {
		const target = await trials.target(campId, durationMs);
		const current = target && (await deps.desired.current(campId));
		if (
			!target ||
			!current ||
			current.tenant !== tenant ||
			current.environment !== options.environment ||
			current.buildId !== target.buildId ||
			!current.predecessorSetId ||
			!(await deps.desired.get(current.predecessorSetId as SetId))
		)
			return undefined;
		return {
			campId,
			rolloutId: target.plan.rolloutId as RolloutId,
			promotionId: target.plan.promotionId as PromotionId,
			buildId: target.buildId,
			current: current.setId as SetId,
			predecessor: current.predecessorSetId as SetId,
			exposedAtMs: target.exposedAtMs,
		};
	}

	function admits(
		grant: CanaryTrialGrant,
		request: CanaryTrialGrantRequest,
		now: number,
	): boolean {
		return (
			grant.id !== "" &&
			grant.mode === request.mode &&
			grant.scope === request.scope &&
			grant.owner === operator &&
			Number.isSafeInteger(grant.issuedAtMs) &&
			Number.isSafeInteger(grant.expiresAtMs) &&
			grant.issuedAtMs <= now &&
			grant.expiresAtMs >= now + durationMs &&
			grant.expiresAtMs - grant.issuedAtMs <= MAX_GRANT_MS
		);
	}

	async function seek(ctx: CdContext): Promise<CanaryTrialStatus> {
		const lease = deps.lease();
		if (!lease) return "no-lease";
		const { seq, attempts } = await read();
		const last = attempts.at(-1);
		if (last && !settled(last)) return last.state;
		const subject = await subjectOf();
		if (!subject) return "idle";
		const ceiling = hash([
			"canary-reduction",
			tenant,
			options.environment,
			campId,
			subject.rolloutId,
			subject.promotionId,
			subject.current,
			subject.predecessor,
			agent.id,
			operator,
			observer,
			options.policyDigest,
			mode,
			CANARY_TRIAL_PERCENT,
			0,
			durationMs,
			CANARY_TRIAL_COOLDOWN_MS,
		]);
		const incident = hash(["canary-regression", tenant, subject.rolloutId]);
		if (attempts.some((prior) => prior.incident === incident)) return "spent";
		if (last && ctx.now() < last.atMs + CANARY_TRIAL_COOLDOWN_MS)
			return "cooldown";
		const agentCtx: CdContext = { ...ctx, principal: agent };
		const request = (
			kind: CanaryTrialGrantRequest["mode"],
			evidence?: string,
		): CanaryTrialGrantRequest => ({
			mode: kind,
			scope: kind === "manual" ? hash([ceiling, incident]) : ceiling,
			incident,
			...(evidence !== undefined && { evidence }),
			subject,
		});
		const early =
			mode === "preauthorized"
				? await options.authorize(request(mode), agentCtx)
				: undefined;
		if (early === "denied") return early;
		if (mode === "preauthorized" && !early) return "awaiting-approval";
		const advice = await options.advise(subject, agentCtx);
		if (advice.action === "hold") return "unassessed";
		if (advice.action !== "reverse") return "watching";
		if (mode === "shadow") return "shadow";
		const wanted = request(mode, advice.evidence);
		const grant = early ?? (await options.authorize(wanted, agentCtx));
		if (grant === "denied") return grant;
		if (!grant) return "awaiting-approval";
		const sample = await options.measure(
			{
				route: subject,
				percent: CANARY_TRIAL_PERCENT,
				sinceMs: subject.exposedAtMs,
			},
			ctx,
		);
		const now = ctx.now();
		if (!measured(sample, CANARY_TRIAL_PERCENT, subject.exposedAtMs, now))
			return "unmeasured";
		if (
			ctx.signal?.aborted ||
			!admits(grant, wanted, now) ||
			advice.tenant !== tenant ||
			advice.environment !== options.environment ||
			advice.campId !== campId ||
			advice.promotionId !== subject.promotionId ||
			advice.current !== subject.current ||
			advice.predecessor !== subject.predecessor ||
			advice.policyDigest !== options.policyDigest ||
			!Number.isSafeInteger(advice.expiresAtMs) ||
			advice.expiresAtMs <= now ||
			advice.expiresAtMs > now + MAX_ADVICE_MS
		)
			return "denied";
		const attempt: CanaryTrialRecord = {
			receipt: hash([wanted.scope, incident, grant.id, advice.evidence, now]),
			incident,
			ceiling,
			scope: wanted.scope,
			evidence: advice.evidence,
			rolloutId: subject.rolloutId,
			current: subject.current,
			predecessor: subject.predecessor,
			mode,
			operator,
			grantId: grant.id,
			grantExpiresAtMs: grant.expiresAtMs,
			reservedAtMs: now,
			deadlineAtMs: now + durationMs,
			state: "reserved",
			atMs: now,
			verified: false,
		};
		if (ctx.signal?.aborted) return "idle";
		const owned = () => deps.lease()?.fence === lease.fence;
		if (!owned()) return "no-lease";
		dispatching = attempt.receipt;
		try {
			await record(seq, attempt, ctx);
			await trials.reduce(
				{
					rolloutId: subject.rolloutId,
					campId,
					receipt: attempt.receipt,
					durationMs,
					deadlineAtMs: attempt.deadlineAtMs,
					owned,
				},
				ctx,
			);
			return "reserved";
		} finally {
			dispatching = undefined;
		}
	}

	async function guard(ctx: CdContext): Promise<CanaryTrialStatus | undefined> {
		const { seq, attempts } = await read();
		const open = attempts.at(-1);
		if (!open) return undefined;
		if (settled(open)) return open.state === "escalated" ? "halted" : undefined;
		const lease = deps.lease();
		if (!lease) return "no-lease";
		const { rolloutId, receipt } = open;
		const id = rolloutId as RolloutId;
		if (seen?.receipt !== receipt) seen = { receipt, atMs: elapsed() };
		const now = ctx.now();
		const due = now >= open.deadlineAtMs || elapsed() - seen.atMs >= durationMs;
		const move = async (state: CanaryTrialState) => {
			await record(
				seq,
				{ ...open, state, atMs: Math.max(open.atMs, ctx.now()) },
				ctx,
			);
			return state;
		};
		const inFlight = dispatching === receipt;
		const outcome = await trials.outcome(id, receipt);
		if (open.state === "restored") {
			if (outcome === "superseded")
				return move(open.verified ? "superseded" : "escalated");
			return now > open.atMs + CANARY_TRIAL_CONFIRM_MS
				? move("escalated")
				: open.state;
		}
		if (outcome === "superseded") return move("superseded");
		if (open.state === "reserved") {
			if (outcome && outcome !== "voided") return move("reduced");
			if (inFlight && !due) return open.state;
			const last = await trials.void({ rolloutId: id, receipt }, ctx);
			return move(last === "voided" ? "abandoned" : "reduced");
		}
		if (open.state !== "restoring") return due ? move("restoring") : open.state;
		const owned = () => deps.lease()?.fence === lease.fence;
		const result = await trials.restore({ rolloutId: id, receipt, owned }, ctx);
		if (!owned()) return "no-lease";
		if (result === "restored") return move("restored");
		if (result === "superseded") return move("superseded");
		return ctx.now() > open.atMs + CANARY_TRIAL_SETTLE_MS
			? move("escalated")
			: open.state;
	}

	async function confirm(ctx: CdContext): Promise<void> {
		if (!deps.lease()) return;
		const { attempts } = await read();
		const open = attempts.at(-1);
		if (!open || (open.state !== "reduced" && open.state !== "restored"))
			return;
		const percent = open.state === "reduced" ? 0 : CANARY_TRIAL_PERCENT;
		const current = await deps.desired.current(campId);
		if (current?.setId !== open.current) return;
		const sample = await options.measure(
			{
				route: {
					campId,
					rolloutId: open.rolloutId as RolloutId,
					buildId: current.buildId as BuildId,
					current: open.current as SetId,
					predecessor: open.predecessor as SetId,
				},
				percent,
				sinceMs: open.atMs,
			},
			ctx,
		);
		const latest = await read();
		const same = latest.attempts.at(-1);
		if (
			ctx.signal?.aborted ||
			same?.receipt !== open.receipt ||
			same.state !== open.state ||
			!measured(sample, percent, open.atMs, ctx.now())
		)
			return;
		const reduced = open.state === "reduced";
		await record(
			latest.seq,
			{
				...same,
				state: reduced
					? "confirmed"
					: same.verified
						? "completed"
						: "escalated",
				verified: same.verified || reduced,
				atMs: Math.max(same.atMs, ctx.now()),
			},
			ctx,
		);
	}

	return Object.freeze({ campId, seek, guard, confirm });
}

export type CanaryTrial = ReturnType<typeof createCanaryTrial>;
