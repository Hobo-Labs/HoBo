import { randomUUID } from "node:crypto";
import type { DurableEventStore, PrincipalRef } from "@hobo/core";
import { ReconcileStatus } from "../_generated/cd_pb.js";
import {
	checkReleaseWatchErrors,
	checkReleaseWatchMinute,
	checkReleaseWatchOutcome,
	checkReleaseWatchSubject,
} from "../_generated/cue/release_watch/parse.js";
import type {
	ReleaseWatchErrors,
	ReleaseWatchIncident,
	ReleaseWatchMinute,
	ReleaseWatchOutcome,
	ReleaseWatchSignal,
	ReleaseWatchSubject,
} from "../_generated/cue/release_watch/types.js";
import type {
	CampId,
	CdContext,
	DesiredStateReader,
	ReconcilerLease,
} from "../ports.js";
import {
	canonicalJson,
	isJsonObject,
	isText,
	msOf,
	sha256Hex,
	toJsonValue,
} from "../promotion/journal.js";
import type { DeliveryActions } from "../service/delivery-actions.js";
import { readStreamHead } from "../stream-head.js";
import {
	createIncidentDispatcher,
	type IncidentJournal,
} from "./dispatcher.js";
import { createReleaseObserver } from "./observer.js";
import { type AvailabilityRoute, createAvailabilityProbe } from "./probe.js";
import { createIncidentRecovery } from "./recovery.js";
import { createReleaseWatch } from "./watch.js";

export type { ReleaseWatchErrors, ReleaseWatchOutcome, ReleaseWatchSubject };

const MINUTE_MS = 60_000;
const SETTLE_MS = 2_000;
const RETRY_MS = 5_000;
const GIVE_UP_MS = 25_000;
const LATE_MS = 30_000;
const COVERAGE = 5;
const CATCH_UP = 15;
const KEPT = 40;
const QUIET_MINUTES = 2;
const READ_TIMEOUT_MS = 10_000;
const UNVERIFIED_AFTER = 30;
const NOTICE_LEASE_MS = 30_000;
const MAX_ROUNDS = 8;

export const RELEASE_WATCH_EVENTS = Object.freeze({
	minute: "cd.ReleaseWatchMinuteRead",
	outcome: "cd.ReleaseWatchIncidentEnded",
});

export type ReleaseIncidentNotice = Readonly<{
	key: string;
	campId: string;
	incident?: string;
	signal?: ReleaseWatchSignal;
	subject?: ReleaseWatchSubject;
}>;

export type ReleaseWatchOptions = Readonly<{
	campId: CampId;
	environment: string;
	response: "observe" | "supervised";
	agent: PrincipalRef;
	limits: Readonly<{
		errors: number;
		minRequests: number;
		lagSeconds: number;
	}>;
	availability: AvailabilityRoute;
	live(ctx: CdContext): Promise<ReleaseWatchSubject | undefined>;
	errors(
		buildId: string,
		atMs: number,
		ctx: CdContext,
	): Promise<ReleaseWatchErrors | undefined>;
	notify(notice: ReleaseIncidentNotice, ctx: CdContext): Promise<void>;
	actions?: Pick<DeliveryActions, "propose" | "proposals" | "withdraw">;
	onOutcome?(outcome: ReleaseWatchOutcome): void;
}>;

export type ReleaseIncidentStatus =
	| "no-lease"
	| "idle"
	| "warming"
	| "watching"
	| "incident"
	| "recovering"
	| "recovered"
	| "superseded"
	| "unverified";

export type ReleaseIncidentReport = Readonly<{
	status: ReleaseIncidentStatus;
	detail: string;
}>;

type Store = DurableEventStore & IncidentJournal;
type Incident = ReleaseWatchIncident;
type Minute = ReleaseWatchMinute;
type Cohort = "baseline" | "candidate";
const COHORTS = ["baseline", "candidate"] as const;

type Watch = Readonly<{
	binding: string;
	subject: ReleaseWatchSubject;
	errors: ReturnType<typeof createReleaseWatch>;
	control: ReturnType<typeof createReleaseWatch>;
	probe: ReturnType<typeof createAvailabilityProbe>;
	observer: ReturnType<typeof createReleaseObserver>;
}>;

type Track = {
	readonly fence: bigint;
	seq: number;
	readonly minutes: Minute[];
	readonly fed: Map<string, number>;
	readonly watches: Map<string, Watch>;
	dispatched: number;
	outcome?: ReleaseWatchOutcome;
	request?: Readonly<{ incident: string; text: string }>;
};

function hash(...parts: readonly (string | number)[]): string {
	return sha256Hex(canonicalJson([...parts]));
}

function hasQueue(store: DurableEventStore): store is Store {
	return "leaseMessages" in store && "completeMessage" in store;
}

export function releaseWatchStream(tenant: string, campId: string): string {
	return `cd.release-watch/${hash(tenant, campId)}`;
}

async function answered<T>(read: Promise<T>): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			read,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(resolve, READ_TIMEOUT_MS, undefined);
			}),
		]);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

function firstMinute({ exposedAtMs }: ReleaseWatchSubject): number {
	return Math.ceil(exposedAtMs / MINUTE_MS) + 1;
}

function servedCohorts(minute: Minute): readonly Cohort[] {
	return minute.serving === "canary" ? COHORTS : [minute.serving];
}

export function createReleaseIncidents(
	options: ReleaseWatchOptions,
	deps: Readonly<{
		store: DurableEventStore;
		tenant: string;
		principal: PrincipalRef;
		desired: Pick<DesiredStateReader, "current" | "status">;
		lease(): ReconcilerLease | undefined;
	}>,
) {
	const { campId, environment, response, agent, limits, actions } = options;
	const { store, tenant, principal, desired } = deps;
	if (!hasQueue(store))
		throw new RangeError("A release watch needs the SQLite journal");
	if (
		!tenant ||
		!campId ||
		!environment ||
		!principal.id ||
		!(limits.errors > 0 && limits.errors < 1) ||
		!(limits.lagSeconds > 0) ||
		!Number.isSafeInteger(limits.minRequests) ||
		limits.minRequests < 1
	)
		throw new RangeError("Invalid release watch");
	if (
		response === "supervised" &&
		(environment !== "staging" || agent.kind !== "agent" || !actions)
	)
		throw new RangeError("Supervised response is for staging Camps only");
	const queue: Store = store;
	const streamId = releaseWatchStream(tenant, campId);
	const noticeQueue = `cd.release-watch.notice/${hash(tenant, campId)}`;
	const policy = hash("release-watch-v1", campId);
	const leaseId = randomUUID();
	let tracked: Promise<Track> | undefined;
	let trackedFence: bigint | undefined;
	let looked:
		| Readonly<{
				minute: number;
				looks: ReturnType<Watch["probe"]["read"]>;
		  }>
		| undefined;
	let askedAtMs = Number.NEGATIVE_INFINITY;
	let dispatcher:
		| Readonly<{
				key: string;
				worker: ReturnType<typeof createIncidentDispatcher>;
		  }>
		| undefined;

	const identity = ({ exposedAtMs: _, ...subject }: ReleaseWatchSubject) => ({
		...subject,
		tenant,
		environment,
	});

	function watchOf(track: Track, subject: ReleaseWatchSubject): Watch {
		const key = canonicalJson(toJsonValue(identity(subject)));
		const known = track.watches.get(key);
		if (known) return known;
		const judged = (limit: number) => ({
			limit,
			severity: "page" as const,
			subject: principal.id,
			cwd: environment,
			maintenance: () => false,
			notify: async () => {},
		});
		const errors = createReleaseWatch(
			{ ...identity(subject), layer: "application", metric: "errors" },
			judged(limits.errors),
		);
		const control = createReleaseWatch(
			{ ...identity(subject), layer: "control", metric: "reconciliation" },
			judged(limits.lagSeconds),
		);
		const probe = createAvailabilityProbe(
			identity(subject),
			judged(1),
			options.availability,
		);
		const { binding } = errors;
		const watch = {
			binding,
			subject,
			errors,
			control,
			probe,
			observer: createReleaseObserver(errors, probe, control, {
				store: queue,
				actor: principal,
				queueName: `cd.release-watch/${binding}`,
			}),
		};
		track.watches.set(key, watch);
		return watch;
	}

	async function load(fence: bigint): Promise<Track> {
		const head = (await readStreamHead(store, streamId))?.revision ?? 0;
		const track: Track = {
			fence,
			seq: head,
			minutes: [],
			fed: new Map(),
			watches: new Map(),
			dispatched: -1,
		};
		if (head === 0) return track;
		for await (const event of store.read(
			streamId,
			Math.max(1, head - KEPT + 1),
		)) {
			const data = toJsonValue(event.data);
			const minute =
				event.type === RELEASE_WATCH_EVENTS.minute &&
				checkReleaseWatchMinute(data);
			const outcome =
				event.type === RELEASE_WATCH_EVENTS.outcome &&
				checkReleaseWatchOutcome(data);
			if (event.tenant === tenant && minute && minute.ok)
				track.minutes.push(minute.value);
			else if (event.tenant === tenant && outcome && outcome.ok)
				track.outcome = outcome.value;
			else
				throw new Error(
					`Unsupported release watch record at ${streamId} sequence ${event.seq}`,
				);
		}
		return track;
	}

	function trackFor({ fence }: ReconcilerLease): Promise<Track> {
		if (!tracked || trackedFence !== fence) {
			const loading = load(fence);
			tracked = loading;
			trackedFence = fence;
			loading.catch(() => {
				if (tracked === loading) tracked = undefined;
			});
		}
		return tracked;
	}

	function requireLease(track: Track, ctx: CdContext) {
		ctx.signal?.throwIfAborted();
		if (deps.lease()?.fence !== track.fence)
			throw new Error("The Camp lease is not held.");
	}

	async function append(
		track: Track,
		type: string,
		value: Minute | ReleaseWatchOutcome,
		ctx: CdContext,
	): Promise<void> {
		requireLease(track, ctx);
		try {
			const { appended } = await store.append(
				streamId,
				[{ type, data: toJsonValue(value) }],
				{
					expectedSeq: track.seq,
					actor: ctx.principal,
					tenant,
					fenceToken: track.fence as ReconcilerLease["fence"],
				},
			);
			if (appended.length !== 1) throw new Error("Nothing was journaled.");
			track.seq += 1;
		} catch (error) {
			tracked = undefined;
			throw error;
		}
	}

	async function openIncident(track: Track): Promise<Incident | undefined> {
		const last = track.minutes.at(-1);
		if (!last) return undefined;
		const cursor = await watchOf(track, last.subject).observer.open(tenant);
		const known = last.incident;
		const incident: Incident | undefined = cursor
			? {
					id: cursor.incident,
					signal: cursor.signal,
					openedAtMs: cursor.openedAtMs,
					detectedAtMs:
						known?.id === cursor.incident
							? known.detectedAtMs
							: (track.minutes.find(
									({ minute }) =>
										minute === Math.floor(cursor.openedAtMs / MINUTE_MS),
								)?.readAtMs ?? cursor.openedAtMs),
				}
			: known;
		return incident && track.outcome?.incident !== incident.id
			? incident
			: undefined;
	}

	async function end(
		track: Track,
		{ id, signal, detectedAtMs }: Incident,
		result: ReleaseWatchOutcome["result"],
		endedAtMs: number,
		ctx: CdContext,
	): Promise<void> {
		const outcome: ReleaseWatchOutcome = {
			incident: id,
			signal,
			result,
			detectedAtMs,
			endedAtMs: Math.max(endedAtMs, detectedAtMs),
		};
		await withdrawAbort(track, id, ctx);
		await append(track, RELEASE_WATCH_EVENTS.outcome, outcome, ctx);
		track.outcome = outcome;
		options.onOutcome?.(outcome);
	}

	async function withdrawAbort(track: Track, incident: string, ctx: CdContext) {
		if (!actions) return;
		const promotionId =
			track.minutes.at(-1)?.subject.deployment.candidate.promotionId;
		const open = (await actions.proposals()).find(
			({ proposal, state }) =>
				state === "awaiting-approval" &&
				proposal.proposedBy === `${agent.kind}:${agent.id}` &&
				proposal.action.verb === "abort" &&
				proposal.action.id === promotionId &&
				proposal.action.reason === reasonFor({ id: incident }),
		);
		if (!open) return;
		requireLease(track, ctx);
		const id = open.proposal.proposalId;
		const result = await actions.withdraw(
			{
				id,
				reason: `Release watch incident ${incident.slice(0, 12)} has ended`,
			},
			{ ...ctx, principal: agent },
		);
		if (!result.ok) {
			const current = (await actions.proposals()).find(
				({ proposal }) => proposal.proposalId === id,
			);
			if (!current || current.state === "awaiting-approval")
				throw new Error(
					"The canary abort is still awaiting approval or its withdrawal is unconfirmed.",
				);
		}
	}

	async function servingAfter({
		deployment,
	}: ReleaseWatchSubject): Promise<Cohort | undefined> {
		const buildId = (await desired.current(campId))?.buildId;
		return COHORTS.find((cohort) => deployment[cohort].digest === buildId);
	}

	async function lagSeconds(
		now: number,
		last: Minute | undefined,
	): Promise<number | undefined> {
		const [set, observed] = await Promise.all([
			desired.current(campId),
			desired.status(campId),
		]);
		const createdAtMs = set && msOf(set.createdAt);
		if (!set || createdAtMs === undefined) return undefined;
		if (
			observed?.setId === set.setId &&
			observed.status === ReconcileStatus.CONVERGED
		)
			return 0;
		const sinceCreated = (now - createdAtMs) / 1000;
		const sinceSeen = last
			? (last.lagSeconds ?? 0) + (now - last.readAtMs) / 1000
			: sinceCreated;
		return Math.max(0, Math.min(sinceCreated, sinceSeen));
	}

	async function readMinute(
		watch: Watch,
		minute: number,
		serving: Minute["serving"],
		last: Minute | undefined,
		ctx: CdContext,
	): Promise<Pick<
		Minute,
		"late" | "readAtMs" | "errors" | "available" | "lagSeconds"
	> | null> {
		const { subject, probe } = watch;
		const atMs = minute * MINUTE_MS;
		const startedAtMs = ctx.now();
		const late = startedAtMs - atMs >= LATE_MS;
		const cohorts = serving === "canary" ? COHORTS : [serving];
		if (!late && looked?.minute !== minute)
			looked = { minute, looks: probe.read() };
		const [rates, looks, lag] = await Promise.all([
			Promise.all(
				cohorts.map(async (cohort) => {
					const sample = await answered(
						options.errors(subject.deployment[cohort].digest, atMs, ctx),
					);
					const checked = sample && checkReleaseWatchErrors(sample);
					return { cohort, sample: checked?.ok ? checked.value : undefined };
				}),
			),
			late ? undefined : looked?.looks,
			late ? undefined : lagSeconds(startedAtMs, last),
		]);
		ctx.signal?.throwIfAborted();
		if (
			!late &&
			rates.some(({ sample }) => !sample) &&
			ctx.now() - atMs < GIVE_UP_MS
		)
			return null;
		const errors: { -readonly [K in Cohort]?: ReleaseWatchErrors } = {};
		for (const { cohort, sample } of rates) if (sample) errors[cohort] = sample;
		const available: { -readonly [K in Cohort]?: boolean } = {};
		for (const cohort of cohorts) {
			const look = looks?.[cohort];
			if (look === true || look === false) available[cohort] = look;
			else if (
				cohort === "candidate" &&
				look === "unavailable" &&
				looks?.baseline === true
			)
				available[cohort] = false;
		}
		return {
			late,
			readAtMs: ctx.now(),
			errors,
			available,
			...(lag !== undefined && { lagSeconds: lag }),
		};
	}

	function measured(
		cohort: Cohort,
		row: Minute,
		earlier: readonly Minute[],
	): ReleaseWatchErrors | undefined {
		const now = row.errors[cohort];
		if (!now || now.requests >= limits.minRequests) return now;
		return earlier
			.filter(
				({ minute, serving, subject }) =>
					serving === "canary" &&
					minute < row.minute &&
					minute >= row.minute - QUIET_MINUTES &&
					canonicalJson(toJsonValue(subject)) ===
						canonicalJson(toJsonValue(row.subject)),
			)
			.map(({ errors }) => errors[cohort])
			.filter((sample) => (sample?.requests ?? 0) >= limits.minRequests)
			.at(-1);
	}

	async function feed(
		watch: Watch,
		row: Minute,
		earlier: readonly Minute[],
	): Promise<void> {
		if (row.serving !== "canary") return;
		const { errors, control, probe } = watch;
		const atMs = row.minute * MINUTE_MS;
		const at = { tenant, now: () => atMs };
		for (const cohort of COHORTS) {
			const sample = measured(cohort, row, earlier);
			if (sample && sample.requests >= limits.minRequests)
				await errors[cohort](
					{
						atMs,
						value: sample.rate,
						unit: "1",
						traffic: sample.requests,
						attributes: {},
					},
					at,
				);
			if (row.lagSeconds !== undefined)
				await control[cohort](
					{
						atMs,
						value: row.lagSeconds,
						unit: "s",
						traffic: 1,
						attributes: {},
					},
					at,
				);
		}
		await probe.record(
			{
				baseline: row.available.baseline ?? "unknown",
				candidate: row.available.candidate ?? "unknown",
			},
			atMs,
			at,
		);
		if (row.minute < row.watchedFrom + COVERAGE - 1) return;
		const readAtMs = row.late
			? atMs
			: Math.min(row.readAtMs, atMs + MINUTE_MS - 1);
		const judged = { tenant, now: () => readAtMs };
		await Promise.all([
			errors.evaluate(judged),
			control.evaluate(judged),
			probe.evaluate(judged),
		]);
	}

	function catchingUp(track: Track, watch: Watch, minute: number): boolean {
		const rows = track.minutes.filter(
			({ subject }) => watchOf(track, subject) === watch,
		);
		return (
			(rows.at(-1)?.readAtMs ?? 0) >= minute * MINUTE_MS &&
			rows.every((row) => row.late || row.minute < row.watchedFrom)
		);
	}

	async function judge(
		track: Track,
		watch: Watch,
		ctx: CdContext,
	): Promise<void> {
		const { binding } = watch;
		const fed = track.fed.get(binding) ?? -1;
		for (const row of track.minutes) {
			if (row.minute <= fed || watchOf(track, row.subject) !== watch) continue;
			await feed(watch, row, track.minutes);
			track.fed.set(binding, row.minute);
		}
		const last = track.minutes.at(-1)?.minute ?? -1;
		if (track.dispatched >= last) return;
		await watch.observer.dispatch({
			tenant,
			subject: principal.id,
			cwd: environment,
			camp: campId,
			after: 0,
			limit: 25,
			signal: ctx.signal ?? new AbortController().signal,
		});
		track.dispatched = last;
	}

	function recoverySample(row: Minute, incident: Incident) {
		const atMs = row.minute * MINUTE_MS;
		const before = atMs <= incident.openedAtMs;
		const cohorts = before ? (["baseline"] as const) : servedCohorts(row);
		const samples = cohorts.flatMap((cohort) => row.errors[cohort] ?? []);
		const steady =
			before ||
			(cohorts.every((cohort) => row.available[cohort] === true) &&
				row.lagSeconds !== undefined &&
				row.lagSeconds <= limits.lagSeconds);
		return samples.length === cohorts.length &&
			samples.every(({ requests }) => requests >= limits.minRequests) &&
			steady
			? {
					kind: "sample" as const,
					atMs,
					value: Math.max(...samples.map(({ rate }) => rate)),
					traffic: Math.min(...samples.map(({ requests }) => requests)),
				}
			: undefined;
	}

	const reasonFor = ({ id }: Pick<Incident, "id">) =>
		`Release watch incident ${id.slice(0, 12)}: the canary's error rate is above its limit and the old version's is not`;

	async function approvedAbort(incident: Incident, promotionId: string) {
		if (!actions || response !== "supervised") return undefined;
		const view = (await actions.proposals()).find(
			({ proposal: { action, proposedBy }, settled }) =>
				action.verb === "abort" &&
				action.id === promotionId &&
				action.reason === reasonFor(incident) &&
				proposedBy === `${agent.kind}:${agent.id}` &&
				settled?.outcome === "applied",
		);
		const { decided, settled } = view ?? {};
		return view && decided && settled
			? {
					kind: "action" as const,
					atMs: msOf(settled.settledAt) ?? 0,
					decision: hash(decided.decisionId),
					receipt: hash(view.proposal.proposalId),
					actor: hash(decided.decidedBy),
				}
			: undefined;
	}

	async function followRecovery(
		track: Track,
		{ binding, subject }: Watch,
		incident: Incident,
		ctx: CdContext,
	) {
		type Resolved = NonNullable<
			ReturnType<Parameters<typeof createIncidentRecovery>[2]["resolve"]>
		>;
		const evidence = new Map<string, Resolved>();
		const recovery = createIncidentRecovery(
			{ ...identity(subject), layer: "application", metric: "errors" },
			{
				incident: hash(incident.id, limits.errors),
				binding,
				policy,
				limit: limits.errors,
				tolerance: limits.errors,
			},
			{
				store,
				authorize: (caller, _scope, access) =>
					caller.principal.kind === principal.kind &&
					caller.principal.id === principal.id &&
					(access === "read" || access === "record"),
				resolve: (reference) => evidence.get(reference),
			},
		);
		type Fact = Parameters<typeof record>[0];
		async function record(
			fact:
				| NonNullable<ReturnType<typeof recoverySample>>
				| NonNullable<Awaited<ReturnType<typeof approvedAbort>>>
				| Readonly<{ kind: "alert"; atMs: number; value: number }>
				| Readonly<{
						kind: "verified";
						atMs: number;
						receipt: string;
						window: string;
						actor: string;
				  }>,
		) {
			const reference = hash(recovery.scope, canonicalJson(fact));
			evidence.set(reference, {
				...fact,
				evidence: reference,
				scope: recovery.scope,
				tenant,
			});
			await recovery.record(reference, { ...ctx, now: () => fact.atMs });
		}
		let report = await recovery.postmortem(ctx);
		const latest = report.latest ?? -1;
		const reached = Math.max(latest, report.history.at(-1)?.atMs ?? -1);
		const facts: Fact[] = track.minutes
			.filter(
				({ minute }) =>
					minute * MINUTE_MS > latest && minute * MINUTE_MS >= reached,
			)
			.filter((row) => watchOf(track, row.subject).binding === binding)
			.flatMap((row) => recoverySample(row, incident) ?? []);
		if (report.detectedAt === null)
			facts.push({
				kind: "alert",
				atMs: incident.openedAtMs,
				value:
					track.minutes.find(
						({ minute }) =>
							minute === Math.floor(incident.openedAtMs / MINUTE_MS),
					)?.errors.candidate?.rate ?? limits.errors,
			});
		const action = await approvedAbort(
			incident,
			subject.deployment.candidate.promotionId,
		);
		if (
			action &&
			!report.actions.some(({ receipt }) => receipt === action.receipt)
		)
			facts.push({
				...action,
				atMs: Math.max(action.atMs, reached, incident.openedAtMs),
			});
		facts.sort((a, b) => a.atMs - b.atMs);
		for (const fact of facts) await record(fact);
		if (facts.length > 0) report = await recovery.postmortem(ctx);
		const receipt = report.actions.at(-1)?.receipt;
		if (
			report.residual === "verification-pending" &&
			receipt &&
			report.window &&
			report.latest !== null
		)
			await record({
				kind: "verified",
				atMs: report.latest,
				receipt,
				window: report.window,
				actor: hash(`${principal.kind}:${principal.id}`),
			});
		return report;
	}

	async function proposeAbort(
		track: Track,
		incident: Incident,
		row: Minute,
		ctx: CdContext,
	): Promise<void> {
		const baseline = measured("baseline", row, track.minutes);
		const candidate = measured("candidate", row, track.minutes);
		if (
			!actions ||
			response !== "supervised" ||
			row.serving !== "canary" ||
			(incident.signal !== "application" && incident.signal !== "mixed") ||
			!baseline ||
			!candidate ||
			baseline.rate > limits.errors ||
			candidate.rate <= limits.errors
		)
			return;
		requireLease(track, ctx);
		const asked = await actions.propose(
			{
				verb: "abort",
				id: row.subject.deployment.candidate.promotionId,
				reason: reasonFor(incident),
			},
			{ ...ctx, principal: agent },
		);
		track.request = {
			incident: incident.id,
			text: asked.ok
				? asked.value.status === "proposed"
					? `abort waits for approval of ${asked.value.id}`
					: "abort approved"
				: `abort refused with ${asked.reasons[0]?.code ?? "no reason"}`,
		};
	}

	const iso = (ms: number) => new Date(ms).toISOString();

	function report(
		track: Track,
		open: Incident | undefined,
		canary: boolean,
	): ReleaseIncidentReport {
		const last = track.minutes.at(-1);
		if (open)
			return {
				status: last?.serving === "canary" ? "incident" : "recovering",
				detail: `${open.signal} ${open.id.slice(0, 12)} detected ${iso(open.detectedAtMs)}${track.request?.incident === open.id ? `, ${track.request.text}` : ""}`,
			};
		if (canary && (!last || last.minute < last.watchedFrom + COVERAGE - 1))
			return { status: "warming", detail: "" };
		const { outcome } = track;
		const ended = outcome
			? `${outcome.signal} ${outcome.incident.slice(0, 12)} detected ${iso(outcome.detectedAtMs)}, ${outcome.result} ${iso(outcome.endedAtMs)} after ${Math.round((outcome.endedAtMs - outcome.detectedAtMs) / 1000)} s`
			: "";
		return canary
			? { status: "watching", detail: ended }
			: { status: outcome?.result ?? "idle", detail: ended };
	}

	function unmeasured({ minutes }: Track): boolean {
		const recent = minutes.slice(-UNVERIFIED_AFTER);
		return (
			recent.length === UNVERIFIED_AFTER &&
			recent.every(
				(row) =>
					row.serving !== "canary" &&
					(row.lagSeconds ?? 0) <= limits.lagSeconds &&
					servedCohorts(row).every(
						(cohort) =>
							row.available[cohort] !== false &&
							((row.errors[cohort]?.requests ?? 0) < limits.minRequests ||
								(row.errors[cohort]?.rate ?? 0) <= limits.errors),
					),
			)
		);
	}

	async function observe(ctx: CdContext): Promise<ReleaseIncidentReport> {
		const forget = () => {
			tracked = undefined;
		};
		ctx.signal?.addEventListener("abort", forget, { once: true });
		try {
			return await watchRelease(ctx);
		} finally {
			ctx.signal?.removeEventListener("abort", forget);
		}
	}

	async function watchRelease(ctx: CdContext): Promise<ReleaseIncidentReport> {
		const lease = deps.lease();
		if (!lease) return { status: "no-lease", detail: "" };
		const track = await trackFor(lease);
		const found = await options.live(ctx);
		const parsed = found && checkReleaseWatchSubject(toJsonValue(found));
		if (parsed && !parsed.ok)
			throw new Error("The live release cannot be identified.");
		const live = parsed?.value;
		const last = track.minutes.at(-1);
		const lastWatch = last && watchOf(track, last.subject);
		if (lastWatch) await judge(track, lastWatch, ctx);
		let open = await openIncident(track);
		const same = live && lastWatch === watchOf(track, live);
		const serving = live
			? "canary"
			: open && last && (await servingAfter(last.subject));
		if (last && open && ((live && !same) || !serving)) {
			await end(track, open, "superseded", ctx.now(), ctx);
			open = undefined;
		}
		const subject = same ? last?.subject : (live ?? (open && last?.subject));
		if (!subject || !serving) return report(track, open, false);
		const watch = watchOf(track, subject);
		const now = ctx.now();
		const target = Math.floor((now - SETTLE_MS) / MINUTE_MS);
		const first = firstMinute(subject);
		let watchedFrom =
			last && lastWatch === watch
				? last.watchedFrom
				: Math.max(
						first,
						now - target * MINUTE_MS < LATE_MS ? target : target + 1,
					);
		let next = Math.max(
			last && lastWatch === watch ? last.minute + 1 : first - COVERAGE,
			target - CATCH_UP + 1,
		);
		if (now < askedAtMs + RETRY_MS) next = target + 1;
		let read = false;
		for (; next <= target; next += 1) {
			const phase = next < first ? "baseline" : serving;
			const reading = await readMinute(
				watch,
				next,
				phase,
				track.minutes.at(-1),
				ctx,
			);
			askedAtMs = reading ? Number.NEGATIVE_INFINITY : now;
			if (!reading) break;
			if (reading.late && next >= watchedFrom && catchingUp(track, watch, next))
				watchedFrom = next + 1;
			const row: Minute = {
				minute: next,
				watchedFrom,
				serving: phase,
				subject,
				...reading,
				...(open && { incident: open }),
			};
			await append(track, RELEASE_WATCH_EVENTS.minute, row, ctx);
			read = true;
			track.minutes.push(row);
			if (track.minutes.length > KEPT) track.minutes.shift();
			await judge(track, watch, ctx);
			open = await openIncident(track);
			if (!open) continue;
			const recovery = await followRecovery(track, watch, open, ctx);
			const cleared = (await watch.observer.open(tenant))?.incident !== open.id;
			const proven =
				recovery.recoveredAt !== null &&
				recovery.latest === row.minute * MINUTE_MS;
			const gone = row.serving !== "canary";
			if (cleared || (gone && proven)) {
				const at = recovery.recoveredAt;
				await end(
					track,
					open,
					"recovered",
					track.minutes.find(({ minute }) => minute * MINUTE_MS === at)
						?.readAtMs ?? row.readAtMs,
					ctx,
				);
				open = undefined;
			} else if (gone && unmeasured(track)) {
				await end(track, open, "unverified", row.readAtMs, ctx);
				open = undefined;
			}
			if (!open && !live) break;
		}
		const latest = track.minutes.at(-1);
		if (read && open && latest) await proposeAbort(track, open, latest, ctx);
		return report(track, open, live !== undefined);
	}

	function noticeOf(
		track: Track,
		body: ReturnType<typeof toJsonValue>,
		key: string,
	): ReleaseIncidentNotice | undefined {
		if (!isJsonObject(body)) return { key, campId };
		const { incident, transition, binding, signal } = body;
		if (transition === "verify-recovery") return undefined;
		const watch = [...track.watches.values()].find(
			(entry) => entry.binding === binding,
		);
		const known = (
			[
				"application",
				"infrastructure",
				"control",
				"mixed",
				"telemetry-gap",
			] as const
		).find((name) => name === signal);
		return {
			key,
			campId,
			...(isText(incident) && { incident: String(incident) }),
			...(known && { signal: known }),
			...(watch && { subject: watch.subject }),
		};
	}

	async function deliver(ctx: CdContext): Promise<number> {
		const lease = deps.lease();
		if (!lease) return 0;
		const track = await trackFor(lease);
		const signal = ctx.signal ?? new AbortController().signal;
		const bindings = [
			...new Set(
				track.minutes.map(({ subject }) => watchOf(track, subject).binding),
			),
		].slice(-MAX_ROUNDS);
		const key = [lease.fence, ...bindings].join("/");
		if (bindings.length > 0 && dispatcher?.key !== key) {
			dispatcher?.worker.close();
			dispatcher = {
				key,
				worker: createIncidentDispatcher({
					store: queue,
					actor: principal,
					leaseId,
					leaseFence: lease.fence,
					routes: bindings.map((binding) => ({
						tenant,
						binding,
						queueName: `cd.release-watch/${binding}`,
						onCall: noticeQueue,
						reviewOnce: async () => "unavailable" as const,
					})),
				}),
			};
		}
		for (let round = 0; dispatcher && round < MAX_ROUNDS; round += 1) {
			const lanes = await dispatcher.worker.dispatch(signal);
			if (lanes.every(({ status }) => status === "idle" || status === "retry"))
				break;
		}
		let delivered = 0;
		for (;;) {
			signal.throwIfAborted();
			const [message] = queue.leaseMessages({
				queueName: noticeQueue,
				leaseId,
				leaseFence: lease.fence,
				maxMessages: 1,
				visibilityTimeoutMs: NOTICE_LEASE_MS,
			});
			if (!message) return delivered;
			const notice = noticeOf(track, message.body, message.idempotencyKey);
			if (notice) await options.notify(notice, ctx);
			queue.completeMessage(
				message.messageId,
				leaseId,
				lease.fence,
				message.deliveryAttempt,
			);
			if (notice) delivered += 1;
		}
	}

	return Object.freeze({ campId, observe, deliver });
}

export type ReleaseIncidents = ReturnType<typeof createReleaseIncidents>;
