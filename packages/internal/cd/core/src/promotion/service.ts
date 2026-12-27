import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	createResolvedDeploymentSet,
	DEPLOYMENT_PLAN_SCHEMA,
	type ResolvedDeploymentSet,
} from "@hobo/control-plane";
import type {
	ActorLeaseHost,
	EventEnvelope,
	EventPosition,
	JournalQuery,
	JsonObject,
} from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { isJsonString } from "@hobo/core/json-value";
import { createSagaStepEmittedEvent, defineSaga } from "@hobo/data-events";
import {
	type BuildRecord,
	BuildSubject,
	type DeltaRecord,
	DeltaRecordSchema,
	HookKind,
	HookPoint,
	type PipelineNodeRecord,
	PolicyMode,
	type PreviewEnvironmentRecord,
	PreviewEnvironmentRecordSchema,
	type PromotionRecord,
	PromotionRecordSchema,
	PromotionState,
	type ReasonRecord,
	ReconcileStatus,
	RolloutStrategy,
	SetOrigin,
	type SetRecord,
	type TaskDefinitionRecord,
	type VerificationSpecRecord,
	VerificationSpecRecordSchema,
	VerificationVerdict,
} from "../_generated/cd_pb.js";
import { checkPromotionAbortRequest } from "../_generated/cue/unnamed/parse.js";
import { approvalSubject, createApprovalLedger } from "../adapters/approval.js";
import type { FanoutAggregateGate } from "../adapters/gatekeeper.js";
import {
	createHookRunner,
	type HookRunner,
	type HookSubject,
} from "../adapters/hooks.js";
import {
	deltaIdFor,
	diffResolvedSets,
	sealResolved,
} from "../adapters/planning.js";
import {
	type DataMigrationRun,
	MIGRATION_LABEL,
	TRAILS_REASON,
	type TrailsContractState,
	type TrailsMigrations,
	type TrailsPhase,
} from "../adapters/trails.js";
import {
	CD_DEFAULTS,
	CD_EVENTS,
	CD_RAMP_DEFAULTS,
	CD_STREAMS,
	DELTA_SCHEMA,
	PROMOTION_SCHEMA,
} from "../events.js";
import { readJournal } from "../journal.js";
import { VIA_APPROVAL } from "../pipelines/availability.js";
import type {
	ActionTarget,
	ApprovalStatus,
	BuildId,
	CampId,
	CdContext,
	CdFactories,
	DeltaId,
	DeltaIntent,
	DeployGate,
	FanoutId,
	GateVerdict,
	Outcome,
	PreviewEnvironments,
	PromoteRequest,
	PromotionId,
	PromotionService,
	PromotionTickOptions,
	Refusal,
	RollbackReviews,
	RolloutId,
	SetId,
	SetResolver,
	SuiteTarget,
	TrafficShifter,
	VerificationId,
} from "../ports.js";
import {
	effectiveStrategy,
	lowerCamp,
	needsTraffic,
	stagePercentsFor,
} from "../rollout/lowering.js";
import {
	type ParsedVerificationSpec,
	parseVerificationSpec,
	READINESS_SUITE,
} from "../verification/spec.js";
import {
	type CampClaim,
	CampClaimLost,
	type CampContention,
	type CampOperation,
	type CampResolution,
	createCampExecution,
} from "./camp-execution.js";
import {
	DRIVER_ONLY_PREFIX,
	previewCampIdFor,
	previewPromotionIdFor,
	promotionIdFor,
	rollbackIdFor,
} from "./ids.js";
import {
	appendAll,
	appendOnce,
	body,
	canonicalJson,
	emitMetric,
	iso,
	type Mutable,
	msOf,
	principalName,
	readStream,
	sha256Hex,
	toJsonValue,
} from "./journal.js";
import { copiesOf, followersOf, setAt } from "./lineage.js";
import type { PlacedCamps } from "./placed.js";
import {
	PROMOTION_METRIC,
	PROMOTION_REASON,
	reason,
	refuse,
} from "./reasons.js";
import { releaseNodeHash, releasePlanHash } from "./release.js";
import {
	createReleasePreviews,
	previewEnvironment,
	type ReleasePreviewHost,
} from "./release-preview.js";
import {
	type CampProgress,
	compensatedFact,
	completedFact,
	copyMeta,
	failureMeta,
	foldPromotion,
	handleEffect,
	overallState,
	PROMOTION_SAGA,
	type PromotionView,
	parseStep,
	recordOf,
	SAGA_FACT,
	STEP,
	type StepName,
	sagaIdOf,
	startedFact,
	stepFact,
} from "./state.js";
import {
	deadlineOf,
	isOpen,
	openTasks,
	owedCompensations,
	TASK_REASON,
	tasksUsedBy,
	unknownWithoutUndo,
	withheldReasons,
} from "./tasks.js";

export type PromotionServiceDeps = Parameters<
	CdFactories["createPromotionService"]
>[0] & {
	readonly traffic?: Pick<TrafficShifter, "offerings">;
	readonly previewReservations?: {
		sweep: (activeCamps: ReadonlySet<string>) => Promise<void>;
	};
	readonly trails?: TrailsMigrations;
	readonly aggregate?: FanoutAggregateGate;
	readonly hooks?: Pick<HookRunner, "run">;
	readonly placed?: PlacedCamps;
	readonly previewHost?: ReleasePreviewHost;
};

const ORIGIN = {
	promote: SetOrigin.PROMOTION,
	rollback: SetOrigin.ROLLBACK,
	"drift-remediate": SetOrigin.DRIFT_ADOPTION,
	up: SetOrigin.UP,
	down: SetOrigin.TEARDOWN,
	preview: SetOrigin.PREVIEW,
	config: SetOrigin.CONFIG,
	topology: SetOrigin.TOPOLOGY,
	failover: SetOrigin.FAILOVER,
	depart: SetOrigin.DEPARTURE,
	"posture-remediate": SetOrigin.POSTURE_REMEDIATION,
} as const satisfies Record<DeltaIntent, SetOrigin>;

type AcquireInput = Parameters<
	ReturnType<typeof createCampExecution>["acquire"]
>[0];

function needsCompensation(progress: CampProgress): boolean {
	return (
		progress.terminal === undefined ||
		progress.terminal === "promoted" ||
		progress.terminal === "compensated"
	);
}

function isClosed(view: PromotionView): boolean {
	return (
		view.rolledBack !== undefined ||
		view.sagaCompleted ||
		(view.preview !== undefined && view.previewExpired)
	);
}

function isFinishedOn(view: PromotionView, campId: CampId): boolean {
	const progress = view.camps.get(campId);
	if (!progress?.terminal) return false;
	if (progress.terminal !== "promoted") return true;
	return (
		(!progress.steps.has(STEP.expanded) ||
			progress.steps.has(STEP.contracted)) &&
		!journaledFailure(view)
	);
}

const RESTORE_WAIT_MS = CD_DEFAULTS.verificationProgressDeadlineMs;

function heldUntilMs(view: PromotionView, campId: CampId): number {
	const progress = view.camps.get(campId);
	if (
		!progress ||
		progress.steps.has(STEP.compensated) ||
		(progress.terminal !== undefined &&
			(!needsCompensation(progress) || !journaledFailure(view)))
	)
		return 0;
	const openUntil = [...progress.tasks.values()].filter(isOpen).map(deadlineOf);
	const failures = [...view.camps.values()].flatMap(
		(camp) => camp.steps.get(STEP.failed)?.atMs ?? [],
	);
	const owed = owedCompensations(progress.tasks);
	const until = Math.max(0, ...openUntil, ...(owed.length > 0 ? failures : []));
	return failures.length === 0
		? until
		: owed.reduce(
				(sum, step) => sum + Number(step.compensation?.waitDeadlineMs ?? 0n),
				owed.length > 0 ? until + RESTORE_WAIT_MS : until,
			);
}

function strategyOf(
	view: PromotionView,
	node: PipelineNodeRecord | undefined,
): RolloutStrategy {
	return view.request.strategy !== RolloutStrategy.UNSPECIFIED
		? view.request.strategy
		: (node?.strategy ?? RolloutStrategy.ALL_AT_ONCE);
}

function operationOf(view: PromotionView): CampOperation {
	return `promotion:${view.promotionId}`;
}

const RESTORE_REFUSED = "restore-refused";

const LINEAGE_FREE: ReadonlySet<DeltaIntent> = new Set(["down", "depart"]);

function resumable(code: string): boolean {
	return code === TRAILS_REASON.held || code === TRAILS_REASON.error;
}

const ABORT_ATTEMPTS = 8;

class CampFailure extends Error {
	constructor(
		readonly campId: string,
		readonly reasons: readonly ReasonRecord[],
		readonly terminal: "rejected" | "failed",
	) {
		super(reasons[0]?.message ?? `Camp ${campId} failed`);
		this.name = "CampFailure";
	}
}

function journaledFailure(view: PromotionView): CampFailure | undefined {
	for (const { campId, failure } of view.camps.values())
		if (failure)
			return new CampFailure(campId, failure.reasons, failure.terminal);
	return undefined;
}

function isAborted(view: PromotionView): boolean {
	return journaledFailure(view)?.reasons[0]?.code === PROMOTION_REASON.aborted;
}

type ContractState = TrailsContractState | "unreadable";

type CrossedContract = Readonly<{
	campId: string;
	targetSetId: string;
	migrationId: string;
	promotionId: string;
	state: Exclude<ContractState, "not-contracted">;
	safeSetId: string | undefined;
	resumes: boolean;
}>;

type SettledContract = Readonly<{
	promotionId: string;
	state: ContractState;
	alone: boolean;
}>;

function crossesContract(crossed: CrossedContract): Refusal {
	const { campId, targetSetId, migrationId, promotionId, state, safeSetId } =
		crossed;
	const contract = `Trails contract of migration ${migrationId} in promotion ${promotionId}`;
	const target = targetSetId === "" ? "an earlier Set" : `Set ${targetSetId}`;
	const instead = safeSetId
		? `Roll back to Set ${safeSetId}, the nearest one that is safe`
		: "No recorded Set is safe to roll back to; promote a build that reads the new data shape";
	const wording = {
		contracted: [
			PROMOTION_REASON.rollbackPastContract,
			`Camp ${campId} completed ${contract}; ${target} expects the old data shape`,
			`run the compensating Trails expand for migration ${migrationId} (re-add the contracted shape) and promote the earlier build again.`,
		],
		"in-progress": [
			PROMOTION_REASON.contractUncertain,
			`Camp ${campId} started ${contract} and it has not finished; ${target} may expect the old data shape`,
			`finish or reverse migration ${migrationId} in Trails and roll back again.`,
		],
		unreadable: [
			PROMOTION_REASON.contractUncertain,
			`Camp ${campId} started ${contract} and its result cannot be read; ${target} may expect the old data shape`,
			`restore access to the Trails journal of migration ${migrationId} and roll back again; the result is read first.`,
		],
	} as const satisfies Record<
		CrossedContract["state"],
		readonly [string, string, string]
	>;
	const [code, message, otherwise] = wording[state];
	return refuse(reason(code, message, `${instead}. Or ${otherwise}`, campId));
}

type MigrationWait = TrailsPhase | "settle";

type MigrationRun = Readonly<{
	view: PromotionView;
	progress: CampProgress;
	applied: string;
	migrationId: string;
}>;

class CampClaimNeeded extends Error {}

const UNCLAIMED: CampClaim = {
	operation: "",
	interrupted: "",
	displaced: [],
	origin: "",
	fence: () => Promise.reject(new CampClaimNeeded()),
	run: () => Promise.reject(new CampClaimNeeded()),
	release: () => Promise.resolve(),
};

const READ_ONLY: CampClaim = { ...UNCLAIMED, run: (read) => read() };

function contended(campId: CampId, contention: CampContention): ReasonRecord {
	return contention.state === "held"
		? reason(
				PROMOTION_REASON.campHeld,
				`Camp ${campId} is being changed by ${contention.operation}`,
				"Retry with the same idempotency key after that operation finishes.",
				campId,
			)
		: reason(
				PROMOTION_REASON.journalConflict,
				`${contention.operation} was interrupted on Camp ${campId} and its outcome is unknown`,
				contention.operation.startsWith("rollback:")
					? "Inspect the Camp's current Set, then roll back with toSetId or expectedCurrentSetId naming the Set you reviewed."
					: "Let the service resume that operation, or inspect the Camp's current Set and roll back with toSetId or expectedCurrentSetId naming the Set you reviewed.",
				campId,
			);
}

const NO_DISPATCH: ActorLeaseHost = {
	acquire() {
		throw new Error(
			"the promotion saga records its own facts and dispatches no aggregate commands",
		);
	},
};

function releaseKey(key: string) {
	if (!key.startsWith(`${DRIVER_ONLY_PREFIX}release:`)) return;
	const [, until, hash, nodeHash] = key
		.slice(DRIVER_ONLY_PREFIX.length)
		.split(":");
	return { until: Number(until), hash, nodeHash };
}
function matchesReview(
	view: PromotionView,
	prepared: Parameters<typeof releasePlanHash>[0],
	ctx: CdContext,
) {
	const key = releaseKey(view.request.idempotencyKey);
	return (
		!key ||
		(ctx.now() < key.until && releasePlanHash(prepared).slice(7) === key.hash)
	);
}

function defaultSpec(): VerificationSpecRecord {
	return create(VerificationSpecRecordSchema, {
		suites: [{ suite: READINESS_SUITE }],
		windowMs: BigInt(CD_DEFAULTS.verificationWindowMs),
		requiredObservations: CD_DEFAULTS.verificationRequiredObservations,
		progressDeadlineMs: BigInt(CD_DEFAULTS.verificationProgressDeadlineMs),
		failOnNoData: CD_DEFAULTS.verificationFailOnNoData,
	});
}

function stagesFor(
	strategy: RolloutStrategy,
	node: PipelineNodeRecord | undefined,
): number[] {
	if (node && node.stagePercents.length > 0) return [...node.stagePercents];
	switch (strategy) {
		case RolloutStrategy.CANARY:
			return [...CD_RAMP_DEFAULTS.canary];
		case RolloutStrategy.EXPERIMENT:
			return [...CD_RAMP_DEFAULTS.experiment];
		default:
			return [...CD_RAMP_DEFAULTS.blueGreen];
	}
}

function asCamp(id: string): CampId {
	// SAFETY: Camp ids in promotion records were parsed as Camp ids at request time.
	return id as CampId;
}

function asBuild(id: string): BuildId {
	return id as BuildId;
}

function asSet(id: string): SetId {
	// SAFETY: Set ids come from SetRecord.predecessor_set_id or the caller's toSetId.
	return id as SetId;
}

const DELTA_PREFIX = "delta_";

function scopedDeltaId(scope: string, deltaId: string): string {
	return `${DELTA_PREFIX}${sha256Hex(canonicalJson({ scope, deltaId })).slice(0, 24)}`;
}

function asDelta(id: string): DeltaId {
	// SAFETY: Delta ids in saga facts were minted by the SetResolver.
	return id as DeltaId;
}

function asRollout(id: string): RolloutId {
	// SAFETY: rollout ids in saga facts come from RolloutOrchestrator.plan.
	return id as RolloutId;
}

function asVerification(id: string): VerificationId {
	// SAFETY: verification ids in saga facts come from VerificationEngine.start.
	return id as VerificationId;
}

function asPromotion(id: string): PromotionId {
	// SAFETY: promotion ids are minted by ids.ts.
	return id as PromotionId;
}

function isRail(build: BuildRecord): boolean {
	return build.manifest?.subject === BuildSubject.RAIL;
}

function storedIdempotencyKey(input: PromoteRequest): string {
	return input.driverOnly === true
		? `${DRIVER_ONLY_PREFIX}${input.idempotencyKey}`
		: input.idempotencyKey;
}

function isDriverOnly(request: PromotionRecord): boolean {
	return request.idempotencyKey.startsWith(DRIVER_ONLY_PREFIX);
}

type PromotionWithPreviews = PromotionService &
	PreviewEnvironments &
	RollbackReviews & {
		readonly releasePreviews:
			| ReturnType<typeof createReleasePreviews>
			| undefined;
	};

export function createPromotionService(
	d: PromotionServiceDeps,
): PromotionWithPreviews {
	const tasks = createHookRunner(d);
	const hooks = d.hooks ?? tasks;
	const taskWaits = new Map<string, number>();
	const execution = createCampExecution(d);
	const resolvedByDelta = new Map<string, ResolvedDeploymentSet>();
	const order: string[] = [];
	const known = new Set<string>();
	const migrationWaits = new Map<
		string,
		Readonly<{ attempts: number; untilMs: number }>
	>();
	let indexedThrough: EventPosition | undefined;

	const metric = (
		name: string,
		atMs: number,
		attributes: Readonly<Record<string, string>>,
		value?: number,
		kind?: "counter" | "histogram",
	) => {
		const point: Mutable<Parameters<typeof emitMetric>[1]> = {
			name,
			atMs,
			attributes: { tenant: d.tenant, ...attributes },
		};
		if (value !== undefined) point.value = value;
		if (kind !== undefined) {
			point.kind = kind;
			point.unit = "ms";
		}
		emitMetric(d.telemetry, point);
	};

	async function refreshIndex(): Promise<void> {
		const options: Mutable<JournalQuery> = { tenant: d.tenant };
		if (indexedThrough !== undefined) options.after = indexedThrough;
		for await (const positioned of readJournal(d.store, options)) {
			indexedThrough = positioned.position;
			const event = positioned.event;
			if (
				event.type !== CD_EVENTS.EnvPromoteRequested &&
				event.type !== CD_EVENTS.EnvPromoteRolledBack
			)
				continue;
			if (!event.streamId.startsWith("cd-promotion-")) continue;
			const id = event.streamId.slice("cd-promotion-".length);
			if (known.has(id)) continue;
			known.add(id);
			order.push(id);
		}
	}

	async function load(
		promotionId: string,
	): Promise<
		| { view: PromotionView; trigger: EventEnvelope; revision: number }
		| undefined
	> {
		const events = await readStream(d.store, CD_STREAMS.promotion(promotionId));
		const view = foldPromotion(promotionId, events);
		const trigger = events.find(
			(e) =>
				e.type === CD_EVENTS.EnvPromoteRequested ||
				e.type === CD_EVENTS.EnvPromoteRolledBack,
		);
		return view && trigger
			? { view, trigger, revision: events.at(-1)?.seq ?? 0 }
			: undefined;
	}

	async function views(): Promise<PromotionView[]> {
		await refreshIndex();
		const out: PromotionView[] = [];
		for (const id of order) {
			const loaded = await load(id);
			if (loaded) out.push(loaded.view);
		}
		return out;
	}

	async function rivals(
		campId: CampId,
		known: readonly PromotionView[],
	): Promise<PromotionView[]> {
		await refreshIndex();
		const settled = known.filter(
			(view) =>
				view.rolledBack ||
				!view.camps.has(campId) ||
				view.camps.get(campId)?.terminal !== undefined,
		);
		const out: PromotionView[] = [];
		for (const id of order) {
			const view =
				settled.find((item) => item.promotionId === id) ??
				(await load(id))?.view;
			if (view) out.push(view);
		}
		return out;
	}

	async function appliedSet(
		view: PromotionView,
		campId: CampId,
	): Promise<string> {
		const steps = view.camps.get(campId)?.steps;
		const applied = steps?.get(STEP.applied)?.handle;
		if (applied !== undefined) return applied;
		if (view.request.subject === BuildSubject.RAIL) {
			const binding = await d.campPolicy.binding(campId);
			return binding?.promotionId === view.promotionId &&
				binding.buildId === view.request.buildId
				? `binding ${binding.enforcedRailDigest || binding.candidateRailDigest}`
				: "";
		}
		const deltaId = steps?.get(STEP.resolved)?.handle;
		if (!deltaId) return "";
		return (await d.desired.decision(asDelta(deltaId)))?.setId ?? "";
	}

	async function recordApplied(
		view: PromotionView,
		campId: CampId,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<boolean> {
		const progress = view.camps.get(campId);
		if (!progress || progress.terminal !== undefined) return false;
		if (progress.steps.has(STEP.applied)) return true;
		const setId = await appliedSet(view, campId);
		if (setId === "") return false;
		await appendStep(view, campId, STEP.applied, setId, ctx, claim);
		return true;
	}

	async function reconciles(
		input: AcquireInput,
		interrupted: string,
		view: PromotionView,
		nowMs: number,
	): Promise<boolean> {
		if (isClosed(view)) return true;
		if (interrupted !== operationOf(view)) return false;
		if (isFinishedOn(view, input.campId)) return true;
		const newer = order.findIndex(
			(id) => input.operation === `promotion:${id}`,
		);
		return (
			view.request.subject !== BuildSubject.RAIL &&
			view.camps.get(input.campId)?.terminal === undefined &&
			nowMs >= heldUntilMs(view, input.campId) &&
			order.indexOf(view.promotionId) < newer &&
			(await appliedSet(view, input.campId)) === ""
		);
	}

	async function openDelta(
		delta: DeltaRecord,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<Outcome<DeltaRecord>> {
		await dropAbandoned(asCamp(delta.campId), delta.deltaId, ctx, claim);
		return claim.run(() => d.desired.open(delta, ctx));
	}

	async function dropAbandoned(
		campId: CampId,
		keep: string,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<void> {
		const left = await d.desired.pending(campId);
		if (left && left.deltaId !== keep && (await isAbandoned(left, claim)))
			await claim.run(() =>
				d.desired
					.reject(
						asDelta(left.deltaId),
						[
							reason(
								PROMOTION_REASON.superseded,
								"an interrupted operation left this Delta open",
								"Nothing to do; the current operation proceeds.",
								campId,
							),
						],
						ctx,
					)
					.catch(() => undefined),
			);
	}

	async function dropRolloutDelta(
		current: SetRecord,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<void> {
		const campId = asCamp(current.campId);
		const left = await d.desired.pending(campId);
		if (
			left?.intent !== "rollback" ||
			left.proposal ||
			left.changes.length > 0 ||
			left.baseSetId !== current.setId ||
			left.deltaId.startsWith(DELTA_PREFIX)
		)
			return;
		await claim.run(() =>
			d.desired.reject(
				asDelta(left.deltaId),
				[
					reason(
						PROMOTION_REASON.superseded,
						"a rollback of the Camp replaced this Delta",
						"Nothing to do; the current operation proceeds.",
						campId,
					),
				],
				ctx,
			),
		);
	}

	async function isAbandoned(
		delta: DeltaRecord,
		claim: CampClaim,
	): Promise<boolean> {
		if (
			delta.intent === "posture-remediate" ||
			(delta.intent === "rollback" && delta.proposal)
		)
			return false;
		if (delta.intent === "rollback" && !delta.deltaId.startsWith(DELTA_PREFIX))
			return (
				delta.changes.length === 0 &&
				(await views()).some((view) => {
					const progress = view.camps.get(delta.campId);
					return (
						progress?.terminal !== undefined &&
						progress.steps.get(STEP.applied)?.handle === delta.baseSetId &&
						progress.steps
							.get(STEP.compensated)
							?.handle.startsWith("rollback rollback_") === true
					);
				})
			);
		return (await views()).every((view) => {
			const progress = view.camps.get(delta.campId);
			const operation = operationOf(view);
			if (
				!progress ||
				progress.terminal !== undefined ||
				view.rolledBack ||
				view.request.subject === BuildSubject.RAIL ||
				operation === claim.operation ||
				claim.displaced.includes(operation)
			)
				return true;
			const opened = progress.steps.get(STEP.resolved)?.handle;
			return opened !== undefined
				? opened !== delta.deltaId
				: view.request.buildId !== delta.buildId ||
						view.intent !== delta.intent;
		});
	}

	async function isPreviewTeardown(input: AcquireInput): Promise<boolean> {
		const [kind, id = ""] = input.operation.split(":", 2);
		if (kind !== "teardown") return false;
		return (await load(id))?.view.preview?.campId === input.campId;
	}

	async function acquire(input: AcquireInput, ctx: CdContext) {
		const acquired = await execution.acquire(input, ctx);
		if (acquired.ok || acquired.contention.state !== "in-doubt")
			return acquired;
		const { operation } = acquired.contention;
		const loaded = await load(operation.slice(operation.indexOf(":") + 1));
		const allowed =
			(await isPreviewTeardown(input)) ||
			(loaded && (await reconciles(input, operation, loaded.view, ctx.now())));
		if (!allowed) return acquired;
		return execution.acquire(
			{ ...input, reconciles: (doubt) => doubt === operation },
			ctx,
		);
	}

	async function claimed(
		promotionId: string,
		campId: CampId,
		operation: CampOperation,
		ctx: CdContext,
		work: (
			fresh: PromotionView,
			claim: CampClaim,
		) => Promise<CampResolution | undefined>,
	): Promise<PromotionView | undefined> {
		const contend = (state: string) =>
			metric(PROMOTION_METRIC.contended, ctx.now(), { camp: campId, state });
		const acquired = await acquire({ campId, operation }, ctx);
		if (!acquired.ok) {
			contend(acquired.contention.state);
			return undefined;
		}
		const { claim } = acquired;
		let resolution: CampResolution = "unchanged";
		try {
			const fresh = (await load(promotionId))?.view;
			if (!fresh) return undefined;
			await recordApplied(fresh, campId, ctx, claim);
			resolution = (await work(fresh, claim)) ?? "settled";
			return fresh;
		} catch (error) {
			if (error instanceof CampClaimLost) {
				contend("lost");
				return undefined;
			}
			if (error instanceof CampFailure) resolution = "settled";
			throw error;
		} finally {
			await claim.release(resolution);
		}
	}

	async function appendStep(
		view: PromotionView,
		campId: string,
		step: StepName,
		handle: string,
		ctx: CdContext,
		claim: CampClaim,
		meta?: JsonObject,
	): Promise<void> {
		const progress = view.camps.get(campId);
		if (progress?.steps.has(step)) return;
		const fact = stepFact(view.promotionId, campId, step, handle);
		const event = await appendOnce({
			store: d.store,
			streamId: CD_STREAMS.promotion(view.promotionId),
			type: SAGA_FACT.stepEmitted,
			data: toJsonValue(fact.data),
			idempotencyKey: `step:${campId}:${step}`,
			fence: claim.fence,
			...(meta && { meta }),
			tenant: d.tenant,
			actor: ctx.principal,
		});
		if (!event)
			throw new Error(
				`${PROMOTION_REASON.journalConflict}: step ${step} of Camp ${campId} lost the stream-head race twice`,
			);
		progress?.steps.set(step, {
			handle:
				parseStep(view.promotionId, event.data)?.handle ??
				String(fact.data.emittedType),
			atMs: ctx.now(),
		});
		metric(PROMOTION_METRIC.step, ctx.now(), { step, camp: campId });
	}

	function campRecord(
		view: PromotionView,
		campId: string,
		state: PromotionState,
		reasons: readonly ReasonRecord[],
	): PromotionRecord {
		return create(PromotionRecordSchema, {
			...view.request,
			targetCampIds: [campId],
			state,
			reasons: [...reasons],
			gateDecisionId: view.gateDecisionId,
		});
	}

	async function appendOutcome(
		view: PromotionView,
		campId: string,
		type: string,
		state: PromotionState,
		reasons: readonly ReasonRecord[],
		ctx: CdContext,
		claim: CampClaim,
	): Promise<void> {
		const event = await appendOnce({
			store: d.store,
			streamId: CD_STREAMS.promotion(view.promotionId),
			type,
			data: body(
				PromotionRecordSchema,
				campRecord(view, campId, state, reasons),
			),
			idempotencyKey: `outcome:${campId}:${type}`,
			fence: claim.fence,
			tenant: d.tenant,
			actor: ctx.principal,
		});
		if (!event)
			throw new Error(
				`${PROMOTION_REASON.journalConflict}: outcome ${type} of Camp ${campId} lost the stream-head race twice`,
			);
		const progress = view.camps.get(campId);
		if (progress) {
			progress.terminal =
				type === CD_EVENTS.EnvPromoted
					? "promoted"
					: type === CD_EVENTS.EnvPromoteSuperseded
						? "superseded"
						: state === PromotionState.FAILED
							? "failed"
							: "rejected";
			progress.reasons = [...reasons];
			if (type === CD_EVENTS.EnvPromoted) progress.promotedAtMs = ctx.now();
		}
	}

	async function replaceable(
		older: PromotionView,
		progress: CampProgress,
		newer: PromotionView,
	): Promise<boolean> {
		const rolloutId = progress.steps.get(STEP.rollout)?.handle;
		if (
			!rolloutId ||
			!isDriverOnly(older.request) ||
			!isDriverOnly(newer.request)
		)
			return false;
		const status = (await d.rollouts.get(asRollout(rolloutId)))?.status;
		return (
			status === "promoted" || status === "failed" || status === "rolled-back"
		);
	}

	async function supersede(
		older: PromotionView,
		campId: CampId,
		newer: PromotionView,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<void> {
		const progress = older.camps.get(campId);
		if (!progress || progress.terminal !== undefined) return;
		const deltaId = progress.steps.get(STEP.resolved)?.handle;
		if (
			deltaId &&
			!progress.steps.has(STEP.applied) &&
			older.request.subject !== BuildSubject.RAIL
		) {
			const delta = await d.desired.get(asDelta(deltaId));
			if (delta)
				await claim.run(() =>
					d.desired.reject(
						asDelta(deltaId),
						[
							reason(
								PROMOTION_REASON.superseded,
								`superseded by ${newer.promotionId}`,
								"Nothing to do; the newer build proceeds.",
								campId,
							),
						],
						ctx,
					),
				);
		}
		await appendOutcome(
			older,
			campId,
			CD_EVENTS.EnvPromoteSuperseded,
			PromotionState.SUPERSEDED,
			[
				reason(
					PROMOTION_REASON.superseded,
					`superseded by newer promotion ${newer.promotionId} of build ${newer.request.buildId}`,
					"Nothing to do; the newer build proceeds.",
					campId,
				),
			],
			ctx,
			claim,
		);
		metric(PROMOTION_METRIC.superseded, ctx.now(), { camp: campId });
	}

	async function nodeOf(
		view: PromotionView,
	): Promise<PipelineNodeRecord | undefined> {
		if (view.request.pipeline === "" || view.request.node === "")
			return undefined;
		const pipeline = await d.pipelines.get(view.request.pipeline);
		const node = pipeline?.nodes.find((n) => n.name === view.request.node);
		const key = releaseKey(view.request.idempotencyKey);
		if (
			key &&
			(!pipeline ||
				!node ||
				releaseNodeHash(pipeline, node).slice(7) !== key.nodeHash)
		)
			return;
		return node;
	}

	async function tasksOf(
		request: Readonly<{ pipeline?: string }>,
	): Promise<readonly TaskDefinitionRecord[]> {
		return request.pipeline
			? ((await d.pipelines.get(request.pipeline))?.tasks ?? [])
			: [];
	}

	async function governedBy(
		pipeline: string,
		node: PipelineNodeRecord,
		fanoutId?: FanoutId,
	): Promise<readonly string[] | undefined> {
		if (node.placement === "") return node.campIds;
		if (!d.placed) return undefined;
		const input: Mutable<Parameters<PlacedCamps>[0]> = {
			pipeline,
			node: node.name,
		};
		if (fanoutId !== undefined) input.fanoutId = fanoutId;
		return d.placed(input);
	}

	function placementUnresolved(pipeline: string, node: PipelineNodeRecord) {
		return reason(
			PROMOTION_REASON.placementUnresolved,
			`node ${pipeline}/${node.name} uses placement ${node.placement} and no recorded decision resolves its Camps`,
			"Decide the placement for the node (or compose the placement reader) before promoting through it.",
			`${pipeline}/${node.name}`,
		);
	}

	async function lineage(
		request: PromoteRequest,
		build: BuildRecord,
		intent: DeltaIntent,
		ctx: CdContext,
	): Promise<Outcome<PipelineNodeRecord | undefined>> {
		if (LINEAGE_FREE.has(intent)) return { ok: true, value: undefined };
		const nowMs = ctx.now();
		const approvals = await d.build.bypasses(request.buildId);
		const approved = (campId: string) =>
			approvals.some(
				(a) => a.campId === campId && (msOf(a.expiresAt) ?? 0) > nowMs,
			);
		const reapply = async (campId: CampId) =>
			(await d.desired.current(campId))?.buildId === build.buildId;
		const coveredBy = async (campId: CampId) =>
			approved(campId) || (await reapply(campId));
		if (request.pipeline !== undefined && request.pipeline !== "") {
			const pipeline = await d.pipelines.get(request.pipeline);
			const node = pipeline?.nodes.find((n) => n.name === request.node);
			if (!pipeline || !node)
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.pipelineUnknown,
							`pipeline ${request.pipeline} has no node ${request.node ?? ""}`,
							"Apply the pipeline first, or name an existing node.",
							request.pipeline,
						),
					],
				};
			const governedCamps = await governedBy(
				request.pipeline,
				node,
				request.fanoutId,
			);
			if (governedCamps === undefined)
				return {
					ok: false,
					reasons: [placementUnresolved(request.pipeline, node)],
				};
			const allowed = new Set(governedCamps);
			const outside = request.targets.filter(
				(t) =>
					!allowed.has(t) &&
					!(
						intent === "preview" &&
						request.sourceCampId !== undefined &&
						allowed.has(request.sourceCampId)
					),
			);
			if (outside.length > 0)
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.targetOutsideNode,
							`Camps ${outside.join(", ")} are not in node ${node.name}`,
							`Promote to the Camps node ${node.name} lists, or add them to the pipeline.`,
							outside.join(","),
						),
					],
				};
			const available = await d.pipelines.available({
				pipeline: request.pipeline,
				node: node.name,
			});
			if (
				available.some(
					(a) =>
						a.buildId === request.buildId &&
						a.via.some((path) => path !== VIA_APPROVAL),
				)
			)
				return { ok: true, value: node };
			const uncovered: CampId[] = [];
			for (const target of request.targets)
				if (!(await coveredBy(target))) uncovered.push(target);
			if (uncovered.length === 0) return { ok: true, value: node };
			const enforce = isRail(build) && node.policyMode === PolicyMode.ENFORCE;
			return {
				ok: false,
				reasons: [
					reason(
						enforce
							? PROMOTION_REASON.shadowRequired
							: PROMOTION_REASON.lineage,
						enforce
							? `Rail build ${build.buildId} is not qualified by an INFORM node upstream of ${node.name}`
							: `Build ${build.buildId} is not available to node ${node.name} (not qualified upstream or not soaked)`,
						enforce
							? "Bind the Rail in INFORM upstream and let it qualify, or record an expiring approval for the Camp."
							: "Promote it through the upstream nodes until it qualifies and soaks, or record an audited hotfix approval (`build.Bypassed`) for the target Camp.",
						uncovered.join(","),
					),
				],
			};
		}
		const governed: string[] = [];
		for (const pipeline of await d.pipelines.list()) {
			for (const node of pipeline.nodes) {
				const camps = await governedBy(pipeline.name, node);
				for (const target of request.targets)
					if (
						(camps === undefined || camps.includes(target)) &&
						!(await coveredBy(target))
					)
						governed.push(
							camps === undefined
								? `${target} (${pipeline.name}/${node.name}: placement unresolved)`
								: `${target} (${pipeline.name}/${node.name})`,
						);
			}
		}
		if (governed.length > 0)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.lineage,
						`Camps ${governed.join(", ")} are governed by a pipeline`,
						"Promote through the pipeline node that lists the Camp so lineage applies.",
						governed.join(","),
					),
				],
			};
		if (isRail(build))
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.shadowRequired,
						"Rail builds promotes only through a Rail pipeline",
						"Define a Rail pipeline with an INFORM node before an ENFORCE node.",
						build.buildId,
					),
				],
			};
		return { ok: true, value: undefined };
	}

	async function railResolved(
		campId: CampId,
	): Promise<{ resolved: ResolvedDeploymentSet; current?: SetRecord }> {
		const current = await d.desired.current(campId);
		if (current)
			return { resolved: await d.desired.resolved(current), current };
		return {
			resolved: createResolvedDeploymentSet({
				tenant: d.tenant,
				environment: campId,
				campId,
				plan: {
					schema: DEPLOYMENT_PLAN_SCHEMA,
					resources: [],
					dependencyOrder: [],
					objective: "min-cost",
				},
				matches: [],
				gatekeeper: {
					decision: "allow",
					gatekeeperDecisionId: "pending",
					obligations: [],
					decidedAt: iso(0),
				},
			}),
		};
	}

	function railDelta(
		view: PromotionView,
		campId: string,
		build: BuildRecord,
		current: SetRecord | undefined,
		ctx: CdContext,
	): DeltaRecord {
		return create(DeltaRecordSchema, {
			schemaVersion: DELTA_SCHEMA,
			deltaId: `delta_rail_${sha256Hex(canonicalJson({ promotion: view.promotionId, campId, build: build.buildId })).slice(0, 20)}`,
			campId,
			baseSetId: current?.setId ?? "",
			buildId: build.buildId,
			openedBy: principalName(ctx.principal),
			proposal: view.request.proposal,
			openedAt: iso(ctx.now()),
			intent: view.intent,
		});
	}

	type Candidate = {
		delta: DeltaRecord;
		resolved: ResolvedDeploymentSet;
		current: SetRecord | undefined;
	};

	async function candidateFor(
		view: PromotionView,
		campId: CampId,
		build: BuildRecord,
		deltaId: string | undefined,
		ctx: CdContext,
	): Promise<Outcome<Candidate>> {
		if (isRail(build)) {
			const { resolved, current } = await railResolved(campId);
			return {
				ok: true,
				value: {
					delta: railDelta(view, campId, build, current, ctx),
					resolved,
					current,
				},
			};
		}
		const current = await d.desired.current(campId);
		const cached = deltaId ? resolvedByDelta.get(deltaId) : undefined;
		const stored = deltaId ? await d.desired.get(asDelta(deltaId)) : undefined;
		if (cached && stored)
			return {
				ok: true,
				value: {
					delta: stored,
					resolved: cached,
					current,
				},
			};
		const resolveInput: Mutable<Parameters<SetResolver["resolve"]>[0]> = {
			build,
			campId,
			intent: view.intent,
		};
		if (
			view.request.deploymentMode === "incremental" ||
			view.request.deploymentMode === "complete"
		)
			resolveInput.deploymentMode = view.request.deploymentMode;
		else if (view.request.deploymentMode !== "")
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.invalidRequest,
						"invalid recorded deployment mode",
						"Start a new promotion with a valid mode.",
						campId,
					),
				],
			};
		if (current) resolveInput.base = current;
		if (view.request.sourceCampId !== "")
			resolveInput.sourceCampId = asCamp(view.request.sourceCampId);
		const resolved = await d.resolver.resolve(resolveInput, ctx);
		if (!resolved.ok) return resolved;
		if (!matchesReview(view, resolved.value, ctx))
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.resolutionChanged,
						"The approved release changed or expired",
						"Review the current Delta again.",
						campId,
					),
				],
			};
		const delta = create(DeltaRecordSchema, {
			...resolved.value.delta,
			deltaId: scopedDeltaId(
				`${view.promotionId}|${campId}`,
				resolved.value.delta.deltaId,
			),
			proposal: view.request.proposal,
		});
		if (deltaId && delta.deltaId !== deltaId)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.resolutionChanged,
						`re-resolving Camp ${campId} produced Delta ${delta.deltaId}, not the recorded ${deltaId}`,
						"The Camp's topology or base Set changed mid-promotion; promote again to resolve against the new state.",
						campId,
					),
				],
			};
		resolvedByDelta.set(delta.deltaId, resolved.value.resolved);
		return {
			ok: true,
			value: {
				delta: stored ?? delta,
				resolved: resolved.value.resolved,
				current,
			},
		};
	}

	async function gate(
		view: PromotionView,
		candidate: Candidate,
		build: BuildRecord,
		node: PipelineNodeRecord | undefined,
		ctx: CdContext,
	): Promise<GateVerdict> {
		const input: Mutable<Parameters<DeployGate["evaluate"]>[0]> = {
			intent: view.intent,
			delta: candidate.delta,
			build,
			resolved: candidate.resolved,
			windows: node ? [...node.windows] : [],
		};
		if (candidate.current) input.current = candidate.current;
		return d.gate.evaluate(input, ctx);
	}

	function windowClosed(verdict: GateVerdict, intent: DeltaIntent): boolean {
		if (!verdict.window || verdict.window.open) return false;
		return !(intent === "rollback" && verdict.window.rollbackAllowed);
	}

	function planRollout(
		view: PromotionView,
		campId: CampId,
		node: PipelineNodeRecord | undefined,
		ctx: CdContext,
	) {
		const strategy = strategyOf(view, node);
		return d.rollouts.plan(
			{
				promotion: create(PromotionRecordSchema, {
					...recordOf(view),
					targetCampIds: [campId],
					strategy,
				}),
				obligations: [],
				verification: node?.verification ?? defaultSpec(),
				stagePercents: stagesFor(strategy, node),
				windows: node ? [...node.windows] : [],
			},
			ctx,
		);
	}

	async function advanceCamp(
		view: PromotionView,
		progress: CampProgress,
		ctx: CdContext,
		all: readonly PromotionView[],
		claim: CampClaim,
	): Promise<void> {
		if (progress.terminal !== undefined) {
			if (progress.terminal === "promoted")
				await contractAfterSoak(view, progress, ctx, claim);
			return;
		}
		const campId = asCamp(progress.campId);
		const has = (step: StepName) => progress.steps.has(step);
		const build = await d.build.get(asBuild(view.request.buildId));
		const fail = (
			reasons: readonly ReasonRecord[],
			terminal: "rejected" | "failed" = has(STEP.applied)
				? "failed"
				: "rejected",
		) => {
			throw new CampFailure(campId, reasons, terminal);
		};
		if (
			!build ||
			(await d.build.isUsable(asBuild(view.request.buildId))) !== true
		)
			return fail([
				reason(
					PROMOTION_REASON.buildUnusable,
					`Build ${view.request.buildId} is yanked, retired or unknown`,
					"Promote other builds; a yanked build never continues.",
					campId,
				),
			]);
		const node = await nodeOf(view);
		const release = releaseKey(view.request.idempotencyKey);
		const nodeChanged = () =>
			fail([
				reason(
					PROMOTION_REASON.resolutionChanged,
					"The reviewed canary configuration changed or expired.",
					"Review the current pipeline node again.",
					campId,
				),
			]);
		if (release && !node) return nodeChanged();
		let yielding = false;
		if (!has(STEP.applied)) {
			const mine = order.indexOf(view.promotionId);
			let held = false;
			for (const other of all) {
				if (other.promotionId === view.promotionId || other.rolledBack)
					continue;
				const theirs = other.camps.get(campId);
				if (!theirs) continue;
				const newer = order.indexOf(other.promotionId) > mine;
				if (
					theirs.terminal !== undefined &&
					(newer || ctx.now() >= heldUntilMs(other, campId))
				)
					continue;
				if (newer) {
					if (isDriverOnly(other.request) && theirs.steps.size === 0) continue;
					if (ctx.now() < heldUntilMs(view, campId)) {
						yielding = true;
						continue;
					}
					await supersede(view, campId, other, ctx, claim);
					return;
				}
				if (
					ctx.now() < heldUntilMs(other, campId) ||
					((await recordApplied(other, campId, ctx, claim)) &&
						!(await replaceable(other, theirs, view)))
				)
					held = true;
				else await supersede(other, campId, view, ctx, claim);
			}
			if (held) return;
		}
		const rail = isRail(build);
		let verdict: GateVerdict | undefined;
		if (!has(STEP.resolved)) {
			const candidate = await candidateFor(view, campId, build, undefined, ctx);
			if (!candidate.ok)
				return fail([
					reason(
						PROMOTION_REASON.resolveFailed,
						`Camp ${campId} could not be resolved`,
						"See the following reasons.",
						campId,
					),
					...candidate.reasons,
				]);
			if (
				!rail &&
				!(await d.desired.get(asDelta(candidate.value.delta.deltaId)))
			) {
				const opened = await openDelta(candidate.value.delta, ctx, claim);
				if (!opened.ok)
					return fail([
						reason(
							PROMOTION_REASON.deltaRefused,
							`Delta for Camp ${campId} was refused`,
							"See the following reasons.",
							campId,
						),
						...opened.reasons,
					]);
			}
			await appendStep(
				view,
				campId,
				STEP.resolved,
				candidate.value.delta.deltaId,
				ctx,
				claim,
			);
		}
		const deltaId = progress.steps.get(STEP.resolved)?.handle ?? "";
		if (!has(STEP.gated)) {
			const candidate = await candidateFor(view, campId, build, deltaId, ctx);
			if (!candidate.ok) return fail(candidate.reasons);
			verdict = await gate(view, candidate.value, build, node, ctx);
			if (verdict.effect === "deny") {
				const denied = verdict.reasons;
				if (!rail)
					await claim.run(() =>
						d.desired.reject(asDelta(deltaId), denied, ctx),
					);
				return fail([
					reason(
						PROMOTION_REASON.gateDenied,
						`the gate denied Camp ${campId} (${verdict.decisionId})`,
						"Correct the causes below and promote again.",
						campId,
					),
					...verdict.reasons,
				]);
			}
			if (windowClosed(verdict, view.intent)) {
				await appendStep(
					view,
					campId,
					STEP.awaitingWindow,
					`${verdict.window?.activeFreezes.join(",") ?? ""} ${verdict.window?.nextOpenAtMs ?? ""}`.trim(),
					ctx,
					claim,
				);
				return;
			}
			await appendStep(
				view,
				campId,
				STEP.gated,
				`${verdict.effect} ${verdict.decisionId}`,
				ctx,
				claim,
			);
		}
		const gatedHandle = progress.steps.get(STEP.gated)?.handle ?? "";
		const needsApproval =
			view.request.proposal ||
			handleEffect(gatedHandle) === "require-approval" ||
			node?.approvalRequired === true;
		if (needsApproval && !has(STEP.approved)) {
			if (has(STEP.approvalDenied))
				return fail([
					reason(
						PROMOTION_REASON.approvalDenied,
						`approval for Camp ${campId} was denied by ${progress.steps.get(STEP.approvalDenied)?.handle ?? ""}`,
						"Address the approver's objection and promote again.",
						campId,
					),
				]);
			const subject = approvalSubject(view.promotionId, campId);
			const requestedAt =
				progress.steps.get(STEP.approvalRequested)?.atMs ?? ctx.now();
			const expiresAtMs = requestedAt + CD_DEFAULTS.approvalTtlMs;
			if (view.request.proposal) {
				await appendStep(
					view,
					campId,
					STEP.approvalRequested,
					`${subject} ${expiresAtMs}`,
					ctx,
					claim,
				);
				if (ctx.now() >= expiresAtMs)
					return fail([
						reason(
							PROMOTION_REASON.approvalExpired,
							`proposal for Camp ${campId} expired unapproved`,
							"Propose again; an operator must approve within the approval TTL.",
							campId,
						),
					]);
				return;
			}
			if (!has(STEP.approvalRequested)) await claim.fence();
			const { requestId } = await d.approvals.request(
				{
					subject,
					summary: `Promote ${build.alias || build.buildId} to ${campId}`,
					obligations: [],
					expiresAtMs,
				},
				ctx,
			);
			const status: ApprovalStatus = await d.approvals.status(requestId);
			if (status === "approved")
				await appendStep(view, campId, STEP.approved, requestId, ctx, claim);
			else if (status === "denied")
				return fail([
					reason(
						PROMOTION_REASON.approvalDenied,
						`approval ${requestId} was denied`,
						"Address the approver's objection and promote again.",
						campId,
					),
				]);
			else if (status === "expired")
				return fail([
					reason(
						PROMOTION_REASON.approvalExpired,
						`approval ${requestId} expired`,
						"Promote again to open a fresh approval request.",
						campId,
					),
				]);
			else {
				await appendStep(
					view,
					campId,
					STEP.approvalRequested,
					`${requestId} ${expiresAtMs}`,
					ctx,
					claim,
				);
				return;
			}
		}
		const subject = {
			promotionId: view.promotionId,
			campId,
			buildId: asBuild(build.buildId),
			pipeline: view.request.pipeline,
			node: view.request.node,
		};
		const runHooks = async (
			point: HookPoint,
			done: StepName,
		): Promise<boolean> => {
			if (has(done)) return true;
			const waitKey = `${view.promotionId}|${campId}`;
			if (ctx.now() < (taskWaits.get(waitKey) ?? 0)) return false;
			const defined = await tasksOf(view.request);
			const ran = await claim.run(() =>
				hooks.run(
					{
						hooks: yielding ? [] : (node?.hooks ?? []),
						tasks: defined,
						point,
						subject,
						fence: claim.fence,
						mayStart: () => claim.run(async () => {}),
					},
					ctx,
				),
			);
			if (!ran.ok && ran.waitUntilMs !== undefined) {
				taskWaits.set(waitKey, ran.waitUntilMs);
				return false;
			}
			taskWaits.delete(waitKey);
			if (!ran.ok)
				return fail([
					reason(
						PROMOTION_REASON.hookFailed,
						`${HookPoint[point]} hooks failed for Camp ${campId}`,
						"See the hook reasons below.",
						campId,
					),
					...ran.reasons,
				]);
			if (yielding) return false;
			await appendStep(view, campId, done, String(ran.value), ctx, claim);
			return true;
		};
		if (!(await runHooks(HookPoint.BEFORE_APPLY, STEP.beforeApply))) return;
		if (yielding) return;
		const migration = await migrationFor(build, campId);
		if (!migration.ok) return fail(migration.reasons);
		const migrationId = migration.value;
		if (migrationId && !has(STEP.expanded)) {
			const expanded = await migrate(
				view,
				campId,
				migrationId,
				"expand",
				ctx,
				claim,
			);
			if (expanded === "waiting") return;
			if (!expanded.ok) {
				if (expanded.reasons.some(({ code }) => resumable(code))) return;
				return fail(expanded.reasons);
			}
			await appendStep(view, campId, STEP.expanded, migrationId, ctx, claim);
		}
		if (!has(STEP.applied)) {
			const candidate = await candidateFor(view, campId, build, deltaId, ctx);
			if (!candidate.ok) return fail(candidate.reasons);
			if (!matchesReview(view, candidate.value, ctx))
				return fail([
					reason(
						PROMOTION_REASON.resolutionChanged,
						"The approved release changed or expired",
						"Review the current Delta again.",
						campId,
					),
				]);
			verdict ??= await gate(view, candidate.value, build, node, ctx);
			if (verdict.effect === "deny") {
				const denied = verdict.reasons;
				if (!rail)
					await claim.run(() =>
						d.desired.reject(asDelta(deltaId), denied, ctx),
					);
				return fail([
					reason(
						PROMOTION_REASON.gateDenied,
						`the gate denied Camp ${campId} at apply (${verdict.decisionId})`,
						"Correct the causes below and promote again.",
						campId,
					),
					...verdict.reasons,
				]);
			}
			if (windowClosed(verdict, view.intent)) {
				await appendStep(
					view,
					campId,
					STEP.awaitingWindow,
					"apply",
					ctx,
					claim,
				);
				return;
			}
			if (view.request.proposal && !rail) {
				const proposed = await d.desired.get(asDelta(deltaId));
				if (proposed?.proposal) {
					const accepted = await claim.run(() =>
						d.desired.update(
							create(DeltaRecordSchema, { ...proposed, proposal: false }),
							ctx,
						),
					);
					if (!accepted.ok) return fail(accepted.reasons);
				}
			}
			if (rail) {
				const mode =
					node?.policyMode === PolicyMode.ENFORCE
						? PolicyMode.ENFORCE
						: PolicyMode.INFORM;
				const bound = await claim.run(() =>
					d.campPolicy.bind(
						{ campId, build, mode, promotionId: asPromotion(view.promotionId) },
						ctx,
					),
				);
				if (!bound.ok)
					return fail(
						[
							reason(
								PROMOTION_REASON.bindFailed,
								`binding Rail ${build.manifest?.declarationHash ?? ""} to Camp ${campId} failed`,
								"See the following reasons.",
								campId,
							),
							...bound.reasons,
						],
						"rejected",
					);
				await appendStep(
					view,
					campId,
					STEP.applied,
					`binding ${PolicyMode[mode]} ${verdict.decisionId}`,
					ctx,
					claim,
				);
			} else {
				const effect =
					verdict.effect === "allow-degraded" ? "allow-degraded" : "allow";
				const gateDecisionId = verdict.decisionId;
				const sealed = sealResolved(candidate.value.resolved, {
					decision: effect,
					decisionId: gateDecisionId,
					obligations: verdict.obligations.map((o) => o.id),
					decidedAtMs: ctx.now(),
				});
				if (release && (!(await nodeOf(view)) || !(ctx.now() < release.until)))
					return nodeChanged();
				const applied = await claim.run(() =>
					d.desired.apply(
						{
							deltaId: asDelta(deltaId),
							gateDecisionId,
							resolved: sealed,
							origin: ORIGIN[view.intent],
						},
						ctx,
					),
				);
				if (!applied.ok)
					return fail(
						[
							reason(
								PROMOTION_REASON.applyFailed,
								`apply to Camp ${campId} was refused`,
								"See the following reasons.",
								campId,
							),
							...applied.reasons,
						],
						"rejected",
					);
				await appendStep(
					view,
					campId,
					STEP.applied,
					applied.value.setId,
					ctx,
					claim,
				);
			}
		}
		const strategy = strategyOf(view, node);
		const spec = node?.verification ?? defaultSpec();
		if (!rail && !has(STEP.rollout)) {
			const planned = await claim.run(() =>
				planRollout(view, campId, node, ctx),
			);
			if (!planned.ok)
				return fail([
					reason(
						PROMOTION_REASON.rolloutFailed,
						`rollout for Camp ${campId} could not be planned`,
						"See the following reasons.",
						campId,
					),
					...planned.reasons,
				]);
			await appendStep(
				view,
				campId,
				STEP.rolloutPlanned,
				planned.value.rolloutId,
				ctx,
				claim,
			);
			await claim.run(() => d.rollouts.run(planned.value, ctx));
			await appendStep(
				view,
				campId,
				STEP.rollout,
				planned.value.rolloutId,
				ctx,
				claim,
			);
		}
		if (!has(STEP.converged)) {
			if (!rail) {
				const snapshot = await d.rollouts.get(
					asRollout(progress.steps.get(STEP.rollout)?.handle ?? ""),
				);
				if (!snapshot) return;
				if (
					snapshot.status === "failed" ||
					snapshot.status === "rolled-back" ||
					snapshot.status === "halted"
				)
					return fail([
						reason(
							PROMOTION_REASON.rolloutFailed,
							`rollout ${snapshot.rolloutId} ended ${snapshot.status} at ${snapshot.percent}%`,
							"Inspect the rollout evidence; the predecessor Set is restored by compensation.",
							campId,
						),
						...snapshot.reasons,
					]);
				if (snapshot.status !== "promoted") return;
			}
			await appendStep(
				view,
				campId,
				STEP.converged,
				rail ? "binding" : "promoted",
				ctx,
				claim,
			);
		}
		if (!(await runHooks(HookPoint.AFTER_CONVERGED, STEP.afterConverged)))
			return;
		if (!has(STEP.qualified)) {
			let verificationId = progress.steps.get(STEP.verification)?.handle;
			const rolloutId = progress.steps.get(STEP.rollout)?.handle;
			const setId = progress.steps.get(STEP.applied)?.handle;
			const reuse =
				!verificationId &&
				!rail &&
				strategy === RolloutStrategy.ALL_AT_ONCE &&
				rolloutId &&
				setId &&
				progress.steps.get(STEP.afterConverged)?.handle === "0" &&
				!node?.hooks.some((hook) => hook.point === HookPoint.AFTER_CONVERGED);
			let result = reuse
				? await d.rollouts.passingVerificationFor?.(
						{
							rolloutId: asRollout(rolloutId),
							setId: asSet(setId),
							promotionId: asPromotion(view.promotionId),
							buildId: asBuild(build.buildId),
							campId,
							spec,
						},
						ctx,
					)
				: undefined;
			if (!result) {
				if (!verificationId) {
					verificationId = await claim.run(() =>
						d.verification.start(
							{
								...(rolloutId &&
									setId &&
									spec.suites.some(
										(item) => item.suite === READINESS_SUITE,
									) && {
										deployment: {
											rolloutId: asRollout(rolloutId),
											setId: asSet(setId),
										},
									}),
								spec,
								buildId: asBuild(build.buildId),
								campId,
								cohortAware:
									strategy === RolloutStrategy.CANARY ||
									strategy === RolloutStrategy.EXPERIMENT,
								startedSinceMs: progress.steps.get(STEP.applied)?.atMs,
							},
							ctx,
						),
					);
					await appendStep(
						view,
						campId,
						STEP.verification,
						verificationId,
						ctx,
						claim,
					);
				}
				result = await d.verification.get(asVerification(verificationId));
			}
			if (!result || result.verdict === VerificationVerdict.UNSPECIFIED) return;
			if (result.verdict !== VerificationVerdict.PASS)
				return fail([
					reason(
						PROMOTION_REASON.verificationFailed,
						`verification ${result.verificationId} ended ${VerificationVerdict[result.verdict]} for Camp ${campId}`,
						"Inspect the verification checks; the predecessor Set is restored by compensation.",
						campId,
					),
					...result.reasons,
				]);
			if (view.request.pipeline !== "" && view.request.node !== "") {
				const qualified = await claim.run(() =>
					d.build.qualify(
						{
							buildId: asBuild(build.buildId),
							campId,
							pipeline: view.request.pipeline,
							node: view.request.node,
							result,
						},
						ctx,
					),
				);
				if (!qualified.ok)
					return fail([
						reason(
							PROMOTION_REASON.qualifyFailed,
							`Builds could not be qualified at Camp ${campId}`,
							"See the following reasons.",
							campId,
						),
						...qualified.reasons,
					]);
			}
			await appendStep(
				view,
				campId,
				STEP.qualified,
				result.verificationId,
				ctx,
				claim,
			);
		}
		if (!(await runHooks(HookPoint.AFTER_QUALIFIED, STEP.afterQualified)))
			return;
		await appendOutcome(
			view,
			campId,
			CD_EVENTS.EnvPromoted,
			PromotionState.PROMOTED,
			[],
			ctx,
			claim,
		);
		metric(PROMOTION_METRIC.promoted, ctx.now(), {
			camp: campId,
			intent: view.intent,
		});
		const recordedAt = msOf(build.recordedAt);
		if (recordedAt !== undefined)
			metric(
				PROMOTION_METRIC.leadTime,
				ctx.now(),
				{ camp: campId },
				Math.max(0, ctx.now() - recordedAt),
				"histogram",
			);
		await contractAfterSoak(view, progress, ctx, claim);
	}

	async function migrationFor(
		build: BuildRecord,
		campId: CampId,
	): Promise<Outcome<string | undefined>> {
		if (d.trails) {
			const migration = await d.trails.migrationFor({ build, campId });
			return { ok: true, value: migration?.migrationId };
		}
		const label = build.manifest?.labels[MIGRATION_LABEL] ?? "";
		if (label === "") return { ok: true, value: undefined };
		return {
			ok: false,
			reasons: [
				reason(
					PROMOTION_REASON.trailsUnavailable,
					`A build names data migration ${label} but no Trails sequencer is composed`,
					"Compose the Trails adapter (`createTrailsMigrations`) into the promotion service.",
					campId,
				),
			],
		};
	}

	async function contractAfterSoak(
		view: PromotionView,
		progress: CampProgress,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<void> {
		if (progress.steps.has(STEP.contracted) || !d.trails) return;
		const migrationId = progress.steps.get(STEP.expanded)?.handle;
		if (!migrationId) return;
		const node = await nodeOf(view);
		if (releaseKey(view.request.idempotencyKey) && !node) return;
		const soakMs = Number(node?.requiredSoakMs ?? 0n);
		const promotedAt = progress.promotedAtMs ?? ctx.now();
		if (ctx.now() < promotedAt + soakMs) return;
		const campId = asCamp(progress.campId);
		if (migrationWaiting(view, campId, "contract", ctx)) return;
		if (await rolledBackPast(campId, progress)) {
			postponeMigration(view, campId, "contract", ctx, undefined);
			return;
		}
		const started = progress.steps.has(STEP.contractStarted);
		const state = started
			? await readContract(campId, migrationId, ctx, claim)
			: "not-contracted";
		if (state === "unreadable") {
			postponeMigration(
				view,
				campId,
				"contract",
				ctx,
				PROMOTION_REASON.contractUncertain,
			);
			return;
		}
		if (state === "not-contracted" && (await laterUnfinished(view, campId))) {
			postponeMigration(view, campId, "contract", ctx, undefined);
			return;
		}
		if (!started)
			await claim.run(() =>
				appendStep(view, campId, STEP.contractStarted, migrationId, ctx, claim),
			);
		if (state !== "contracted") {
			const ran = await migrate(
				view,
				campId,
				migrationId,
				"contract",
				ctx,
				claim,
			);
			if (ran === "waiting" || !ran.ok) return;
		}
		await appendStep(view, campId, STEP.contracted, migrationId, ctx, claim);
	}

	async function readContract(
		campId: CampId,
		migrationId: string,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<ContractState> {
		return claim.run(async () => {
			try {
				return d.trails
					? await d.trails.contractState({ migrationId, campId }, ctx)
					: "unreadable";
			} catch {
				return "unreadable";
			}
		});
	}

	async function contractOutcome(
		view: PromotionView,
		progress: CampProgress,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<ContractState> {
		if (progress.steps.has(STEP.contracted)) return "contracted";
		const migrationId = progress.steps.get(STEP.contractStarted)?.handle;
		if (!migrationId) return "not-contracted";
		const campId = asCamp(progress.campId);
		const state = await readContract(campId, migrationId, ctx, claim);
		if (state === "contracted" && claim !== READ_ONLY)
			await appendStep(view, campId, STEP.contracted, migrationId, ctx, claim);
		return state;
	}

	async function settleContract(
		view: PromotionView,
		progress: CampProgress,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<ContractState | "waiting"> {
		const state = await contractOutcome(view, progress, ctx, claim);
		const migrationId = progress.steps.get(STEP.contractStarted)?.handle;
		if (!migrationId || state === "contracted" || state === "not-contracted")
			return state;
		const campId = asCamp(progress.campId);
		if (state === "unreadable") {
			postponeMigration(
				view,
				campId,
				"settle",
				ctx,
				PROMOTION_REASON.contractUncertain,
			);
			return "waiting";
		}
		const ran = await migrate(
			view,
			campId,
			migrationId,
			"contract",
			ctx,
			claim,
			"settle",
		);
		if (ran === "waiting" || !ran.ok) return "waiting";
		await appendStep(view, campId, STEP.contracted, migrationId, ctx, claim);
		return "contracted";
	}

	async function setsOf(campId: CampId): Promise<readonly SetRecord[]> {
		const sets = new Map(
			(await d.desired.history(campId)).map((set) => [set.setId, set]),
		);
		const newestFirst: SetRecord[] = [];
		for (
			let set = await d.desired.current(campId);
			set;
			set = sets.get(set.predecessorSetId)
		)
			newestFirst.push(set);
		return newestFirst.reverse();
	}

	async function laterUnfinished(
		view: PromotionView,
		campId: CampId,
	): Promise<boolean> {
		const currentSetId = (await d.desired.current(campId))?.setId;
		if (
			currentSetId === view.camps.get(campId)?.steps.get(STEP.applied)?.handle
		)
			return false;
		return (await views()).some((later) => {
			const progress = later.camps.get(campId);
			if (
				!progress ||
				progress.steps.get(STEP.applied)?.handle !== currentSetId ||
				isClosed(later)
			)
				return false;
			return (
				[...later.camps.values()].some((camp) => camp.terminal === undefined) ||
				(needsCompensation(progress) && journaledFailure(later) !== undefined)
			);
		});
	}

	async function rolledBackPast(
		campId: CampId,
		progress: CampProgress,
	): Promise<boolean> {
		const applied = progress.steps.get(STEP.applied)?.handle ?? "";
		const currentSetId = (await d.desired.current(campId))?.setId ?? "";
		if (currentSetId === applied) return false;
		const sets = await setsOf(campId);
		return (
			sets.some(({ setId }) => setId === applied) &&
			!followersOf(sets, applied, new Set(), copiesOf(await views())).surely(
				currentSetId,
			)
		);
	}

	async function migrationRuns(campId: CampId, all: readonly PromotionView[]) {
		const migrations = new Map<string, MigrationRun[]>();
		for (const view of all) {
			const progress = view.camps.get(campId);
			const applied = progress?.steps.get(STEP.applied)?.handle;
			const migrationId = progress?.steps.get(STEP.expanded)?.handle;
			if (!progress || !applied || !migrationId) continue;
			const build = await d.build.get(asBuild(view.request.buildId));
			const name = build?.manifest?.labels[MIGRATION_LABEL] || migrationId;
			const runs = migrations.get(name) ?? [];
			migrations.set(name, [...runs, { view, progress, applied, migrationId }]);
		}
		return [...migrations.values()];
	}

	async function contractsOf(
		campId: CampId,
		all: readonly PromotionView[],
		ctx: CdContext,
		claim: CampClaim,
		settled?: SettledContract,
	) {
		const migrations = await migrationRuns(campId, all);
		if (migrations.length === 0) return undefined;
		const sets = await setsOf(campId);
		const currentSetId = sets.at(-1)?.setId ?? "";
		const copies = copiesOf(all);
		const contracts = [];
		for (const runs of migrations) {
			const carriers = new Set(runs.map(({ applied }) => applied));
			const own = runs.find(
				({ view }) => view.promotionId === settled?.promotionId,
			);
			const alone = settled?.alone && own;
			const recorded = runs.filter(({ progress }) =>
				progress.steps.has(STEP.contracted),
			);
			const asked = alone ? [own] : recorded.length > 0 ? recorded : runs;
			const read: (MigrationRun &
				Pick<CrossedContract, "state" | "resumes"> &
				Readonly<{ since: string }>)[] = [];
			for (const run of asked) {
				const { view, progress } = run;
				const state =
					settled && run === own
						? settled.state
						: await contractOutcome(view, progress, ctx, claim);
				const step = state === "contracted" ? STEP.contracted : undefined;
				const { atMs } = progress.steps.get(step ?? STEP.contractStarted) ?? {};
				const since = setAt(sets, run.applied, atMs ?? ctx.now());
				const current = followersOf(sets, since, carriers, copies);
				if (state === "not-contracted") continue;
				if (state === "contracted" || alone || current.maybe(currentSetId))
					read.push({
						...run,
						state,
						since: state === "contracted" ? since : currentSetId,
						resumes: current.surely(currentSetId),
					});
			}
			const ended = read.filter(({ state }) => state === "contracted");
			const age = ({ since }: (typeof read)[number]) =>
				sets.findIndex(({ setId }) => setId === since);
			const [binding] = (ended.length > 0 ? ended : read).sort(
				(a, b) => age(a) - age(b),
			);
			if (binding)
				contracts.push({
					...binding,
					own: binding.view.promotionId === settled?.promotionId,
					follows: followersOf(sets, binding.since, carriers, copies).surely,
				});
		}
		return { campId, sets, all, contracts, settled };
	}

	type ContractSnapshot = Awaited<ReturnType<typeof contractsOf>>;

	function followedContracts(
		known: ContractSnapshot,
		targetSetId: string,
	): readonly string[] {
		if (!known) return [];
		const { contracts } = known;
		return contracts
			.filter(
				({ state, follows }) => state === "contracted" && follows(targetSetId),
			)
			.map(({ migrationId }) => migrationId);
	}

	async function crossedContract(
		known: ContractSnapshot,
		targetSetId: string,
	): Promise<CrossedContract | undefined> {
		if (!known) return undefined;
		const { campId, sets, all, contracts, settled } = known;
		const crossed = contracts
			.filter(
				({ follows, own }) => !follows(targetSetId) && (!settled?.alone || own),
			)
			.reverse();
		const named =
			crossed.find(({ state }) => state === "contracted") ?? crossed[0];
		if (!named) return undefined;
		return {
			campId,
			targetSetId,
			migrationId: named.migrationId,
			promotionId: named.view.promotionId,
			state: named.state,
			resumes: named.resumes,
			safeSetId: await safeSet(
				campId,
				sets,
				all,
				contracts.map(({ follows }) => follows),
			),
		};
	}

	async function safeSet(
		campId: CampId,
		oldestFirst: readonly SetRecord[],
		all: readonly PromotionView[],
		follows: readonly ((setId: string) => boolean)[],
	): Promise<string | undefined> {
		const current = oldestFirst.at(-1);
		const unproven = new Set(
			all.flatMap(({ camps }) => {
				const progress = camps.get(campId);
				return progress &&
					(progress.failure || progress.terminal !== "promoted")
					? [progress.steps.get(STEP.applied)?.handle ?? ""]
					: [];
			}),
		);
		for (const { setId, origin, buildId, planHash } of oldestFirst)
			if (
				origin !== SetOrigin.TEARDOWN &&
				origin !== SetOrigin.DEPARTURE &&
				origin !== SetOrigin.ROLLBACK &&
				!unproven.has(setId) &&
				(buildId !== current?.buildId || planHash !== current.planHash) &&
				follows.every((safe) => safe(setId)) &&
				(await d.build.isUsable(asBuild(buildId))) === true
			)
				return setId;
		return undefined;
	}

	function migrationWaiting(
		view: PromotionView,
		campId: CampId,
		wait: MigrationWait,
		ctx: CdContext,
	): boolean {
		const last = migrationWaits.get(`${view.promotionId}|${campId}|${wait}`);
		return last !== undefined && ctx.now() < last.untilMs;
	}

	function postponeMigration(
		view: PromotionView,
		campId: CampId,
		wait: MigrationWait,
		ctx: CdContext,
		code: string | undefined,
	): void {
		if (code)
			metric(PROMOTION_METRIC.stepError, ctx.now(), {
				camp: campId,
				reason: code,
			});
		const key = `${view.promotionId}|${campId}|${wait}`;
		const attempts = (migrationWaits.get(key)?.attempts ?? 0) + 1;
		migrationWaits.set(key, {
			attempts,
			untilMs:
				ctx.now() + CD_DEFAULTS.leaseRenewMs * 2 ** Math.min(attempts - 1, 6),
		});
	}

	async function migrate(
		view: PromotionView,
		campId: CampId,
		migrationId: string,
		phase: TrailsPhase,
		ctx: CdContext,
		claim: CampClaim,
		wait: MigrationWait = phase,
	): Promise<Outcome<DataMigrationRun> | "waiting"> {
		const { trails } = d;
		if (!trails) return { ok: false, reasons: [] };
		if (migrationWaiting(view, campId, wait, ctx)) return "waiting";
		const ran = await claim.run(() =>
			trails.run(
				{ migrationId, promotionId: view.promotionId, campId, phase },
				ctx,
			),
		);
		if (ran.ok) migrationWaits.delete(`${view.promotionId}|${campId}|${wait}`);
		else
			postponeMigration(
				view,
				campId,
				wait,
				ctx,
				ran.reasons.find(
					({ code }) =>
						code === TRAILS_REASON.error || code === TRAILS_REASON.refused,
				)?.code,
			);
		return ran;
	}

	async function compensate(
		promotionId: string,
		failure: CampFailure,
		ctx: CdContext,
	): Promise<PromotionView | undefined> {
		let view = (await load(promotionId))?.view;
		if (!view) return undefined;
		let complete = true;
		for (const campId of [...view.camps.keys()].map(asCamp)) {
			const known = view.camps.get(campId);
			if (!known || !needsCompensation(known)) continue;
			if (
				migrationWaiting(view, campId, "settle", ctx) ||
				ctx.now() < (taskWaits.get(`${promotionId}|${campId}|undo`) ?? 0) ||
				(openTasks(known.tasks).length === 0 &&
					(await undoReadiness(known, view, ctx)) === "waiting")
			) {
				complete = false;
				continue;
			}
			const visited = await claimed(
				promotionId,
				campId,
				operationOf(view),
				ctx,
				async (fresh, claim) => {
					if (!(await compensateCamp(fresh, campId, failure, ctx, claim)))
						complete = false;
					return undefined;
				},
			);
			if (visited) view = visited;
			else complete = false;
		}
		if (!complete) return undefined;
		await appendOnce({
			store: d.store,
			streamId: CD_STREAMS.promotion(view.promotionId),
			type: SAGA_FACT.compensated,
			data: toJsonValue(
				compensatedFact(
					view.promotionId,
					`${failure.campId}`,
					failure.reasons[0]?.code ?? "failed",
				).data,
			),
			idempotencyKey: "saga:compensated",
			tenant: d.tenant,
			actor: ctx.principal,
		});
		metric(
			failure.terminal === "rejected" &&
				!failure.reasons.some((r) => r.code === PROMOTION_REASON.compensated)
				? PROMOTION_METRIC.refused
				: PROMOTION_METRIC.failed,
			ctx.now(),
			{ camp: failure.campId, reason: failure.reasons[0]?.code ?? "" },
		);
		if (view.camps.size > 1)
			metric(PROMOTION_METRIC.compensated, ctx.now(), {
				camps: String(view.camps.size),
			});
		return view;
	}

	async function undoReadiness(
		progress: CampProgress,
		view: PromotionView,
		ctx: CdContext,
	): Promise<"ready" | "waiting" | Readonly<{ withheld: string }>> {
		const restored = progress.steps.get(STEP.restored);
		const applied = progress.steps.get(STEP.applied)?.handle;
		if (!restored || !applied) return "ready";
		if (restored.handle === RESTORE_REFUSED)
			return { withheld: "the previous release was not restored" };
		if (view.request.subject === BuildSubject.RAIL) return "ready";
		if (restored.handle === applied)
			return { withheld: "no earlier release replaced the failed one" };
		const observed = await d.desired.status(asCamp(progress.campId));
		if (
			observed?.status === ReconcileStatus.CONVERGED &&
			observed.setId === restored.handle
		)
			return "ready";
		return ctx.now() < restored.atMs + RESTORE_WAIT_MS
			? "waiting"
			: { withheld: "the restored release did not converge" };
	}

	async function undoTasks(
		view: PromotionView,
		progress: CampProgress,
		subject: HookSubject,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<readonly ReasonRecord[] | "waiting"> {
		const { campId } = progress;
		const waitKey = `${view.promotionId}|${campId}|undo`;
		const settled = await claim.run(() =>
			tasks.settle({ subject, fence: claim.fence }, ctx),
		);
		if ("waitUntilMs" in settled) {
			taskWaits.set(waitKey, settled.waitUntilMs);
			return "waiting";
		}
		const owed = owedCompensations(settled.steps);
		const unknown = unknownWithoutUndo(settled.steps, campId);
		if (progress.unreadableTasks.size > 0)
			return [
				...unknown,
				...[...progress.unreadableTasks].map((key) =>
					reason(
						TASK_REASON.compensationWithheld,
						`Task step ${key} is unreadable, so no task was compensated.`,
						"Read the step in the promotion journal and the executor's record, then undo it by hand if needed.",
						campId,
					),
				),
				...withheldReasons(owed, campId, "a task step is unreadable"),
			];
		if (owed.length === 0) return unknown;
		const readiness = await undoReadiness(progress, view, ctx);
		if (readiness === "waiting") return readiness;
		if (readiness !== "ready")
			return [...unknown, ...withheldReasons(owed, campId, readiness.withheld)];
		const undone = await claim.run(() =>
			tasks.compensate({ subject, fence: claim.fence }, ctx),
		);
		if (!undone.ok && undone.waitUntilMs !== undefined) {
			taskWaits.set(waitKey, undone.waitUntilMs);
			return "waiting";
		}
		taskWaits.delete(waitKey);
		return undone.ok ? unknown : [...unknown, ...undone.reasons];
	}

	async function compensateCamp(
		view: PromotionView,
		campId: CampId,
		failure: CampFailure,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<boolean> {
		const progress = view.camps.get(campId);
		if (!progress || !needsCompensation(progress)) return true;
		const compensated = progress.steps.has(STEP.compensated);
		const restored = compensated || progress.steps.has(STEP.restored);
		const applied = progress.steps.get(STEP.applied)?.handle;
		const current = await d.desired.current(campId);
		const holdsCamp = current?.setId === applied;
		const settle = holdsCamp ? settleContract : contractOutcome;
		const contract =
			restored || applied === undefined
				? "not-contracted"
				: await settle(view, progress, ctx, claim);
		if (contract === "waiting") return false;
		const all = restored || applied === undefined ? [] : await views();
		const known =
			restored || applied === undefined
				? undefined
				: await contractsOf(campId, all, ctx, claim, {
						promotionId: view.promotionId,
						state: contract,
						alone: !holdsCamp,
					});
		const crossed = await crossedContract(
			known,
			holdsCamp ? (current?.predecessorSetId ?? "") : "",
		);
		if (holdsCamp && crossed && crossed.state !== "contracted") {
			const { migrationId, promotionId } = crossed;
			await appendStep(
				view,
				campId,
				STEP.contractAwaited,
				`${migrationId} in promotion ${promotionId}`,
				ctx,
				claim,
			);
			const earlier = all.find((row) => row.promotionId === promotionId);
			const run = earlier?.camps.get(campId);
			if (
				earlier &&
				run &&
				crossed.state === "in-progress" &&
				crossed.resumes &&
				(await settleContract(earlier, run, ctx, claim)) !== "waiting"
			)
				return false;
			postponeMigration(
				view,
				campId,
				"settle",
				ctx,
				PROMOTION_REASON.contractUncertain,
			);
			return false;
		}
		const node = await nodeOf(view);
		const failed = campId === failure.campId;
		const subject = {
			promotionId: view.promotionId,
			campId,
			buildId: asBuild(view.request.buildId),
			pipeline: view.request.pipeline,
			node: view.request.node,
		};
		if (!restored && (failed || progress.steps.has(STEP.applied)))
			await claim.run(() =>
				hooks.run(
					{ hooks: node?.hooks ?? [], point: HookPoint.ON_FAILURE, subject },
					ctx,
				),
			);
		const reasons: ReasonRecord[] = failed
			? [...failure.reasons]
			: [
					reason(
						PROMOTION_REASON.compensated,
						`compensated: Camp ${failure.campId} of the same promotion failed`,
						"Fix the failing Camp and promote the group again.",
						campId,
					),
				];
		const openDelta = progress.steps.get(STEP.resolved)?.handle;
		if (
			openDelta &&
			!restored &&
			!progress.steps.has(STEP.applied) &&
			view.request.subject !== BuildSubject.RAIL
		)
			await claim.run(() => d.desired.reject(asDelta(openDelta), reasons, ctx));
		let handle = progress.steps.get(STEP.restored)?.handle ?? "unapplied";
		let copied: JsonObject | undefined;
		if (!restored && progress.steps.has(STEP.applied)) {
			const outcome = crossed
				? crossesContract(crossed)
				: await restoreCamp(
						view,
						progress,
						failure.reasons[0]?.message ?? "compensation",
						ctx,
						claim,
					);
			if (!outcome.ok) reasons.push(...outcome.reasons);
			handle = outcome.ok ? outcome.value : RESTORE_REFUSED;
			if (holdsCamp && current && outcome.ok && handle !== applied)
				copied = copyMeta(handle, current.predecessorSetId);
			if (holdsCamp && current && crossed)
				await dropRolloutDelta(current, ctx, claim);
		}
		if (
			!compensated &&
			(owedCompensations(progress.tasks).length > 0 ||
				openTasks(progress.tasks).length > 0 ||
				unknownWithoutUndo(progress.tasks, campId).length > 0 ||
				progress.unreadableTasks.size > 0)
		) {
			await appendStep(view, campId, STEP.restored, handle, ctx, claim, copied);
			const undone = await undoTasks(view, progress, subject, ctx, claim);
			if (undone === "waiting") return false;
			const told = new Set(reasons.map(({ message }) => message));
			reasons.push(...undone.filter(({ message }) => !told.has(message)));
		}
		if (!compensated && progress.steps.has(STEP.applied))
			await appendStep(
				view,
				campId,
				STEP.compensated,
				handle,
				ctx,
				claim,
				copied,
			);
		await appendOutcome(
			view,
			campId,
			CD_EVENTS.EnvPromoteRejected,
			failed && failure.terminal === "rejected"
				? PromotionState.REJECTED
				: PromotionState.FAILED,
			reasons,
			ctx,
			claim,
		);
		return true;
	}

	async function restoreCamp(
		view: PromotionView,
		progress: CampProgress,
		why: string,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<Outcome<string>> {
		const campId = asCamp(progress.campId);
		const rolloutIds = [STEP.rolloutPlanned, STEP.rollout].flatMap(
			(step) => progress.steps.get(step)?.handle ?? [],
		);
		for (const rolloutId of new Set(rolloutIds))
			await claim.run(() =>
				d.rollouts.rollback(
					{ rolloutId: asRollout(rolloutId), reason: why },
					ctx,
				),
			);
		const build = await d.build.get(asBuild(view.request.buildId));
		if (build && isRail(build)) {
			const restored = await claim.run(() =>
				d.campPolicy.restore(
					{ campId, promotionId: asPromotion(view.promotionId) },
					ctx,
				),
			);
			return restored.ok
				? { ok: true, value: `binding ${restored.value.enforcedRailDigest}` }
				: restored;
		}
		const applied = progress.steps.get(STEP.applied)?.handle ?? "";
		const restored = await rollbackSet(
			campId,
			applied,
			undefined,
			`${view.promotionId}|${campId}|compensate`,
			ctx,
			claim,
		);
		return restored.ok ? { ok: true, value: restored.value.setId } : restored;
	}

	async function rollbackSet(
		campId: CampId,
		expectedCurrent: string,
		toSetId: SetId | undefined,
		scope: string,
		ctx: CdContext,
		claim: CampClaim,
		strictCurrent = false,
		applying: () => void = () => {},
	): Promise<Outcome<SetRecord>> {
		const current = await d.desired.current(campId);
		if (!current)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.rollbackNoPredecessor,
						`Camp ${campId} has no current Set`,
						"Nothing to roll back; promote builds to the Camp.",
						campId,
					),
				],
			};
		if (expectedCurrent !== "" && current.setId !== expectedCurrent) {
			if (strictCurrent)
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.journalConflict,
							`the current Set changed while rollback ${scope} was being prepared`,
							"Inspect and reconcile the current Set before retrying.",
							campId,
						),
					],
				};
			return { ok: true, value: current };
		}
		const targetId = toSetId ?? current.predecessorSetId;
		const target =
			targetId === "" ? undefined : await d.desired.get(asSet(targetId));
		if (!target) {
			if (targetId === "" && !strictCurrent)
				return { ok: true, value: current };
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.rollbackNoPredecessor,
						`Camp ${campId} has no predecessor Set to restore`,
						"Exposure was zeroed; promote a known-good build or tear the Camp down with `hobo down`.",
						campId,
					),
				],
			};
		}
		if (target.setId === current.setId) {
			await dropRolloutDelta(current, ctx, claim);
			await dropAbandoned(campId, "", ctx, claim);
			return { ok: true, value: current };
		}
		const build = await d.build.get(asBuild(target.buildId));
		if (!build || (await d.build.isUsable(asBuild(target.buildId))) !== true)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.rollbackTargetUnusable,
						`the predecessor Set's build ${target.buildId} is yanked or retired`,
						"Name an earlier Set with toSetId, or promote a known-good build.",
						campId,
					),
				],
			};
		const before = await d.desired.resolved(current);
		const after = await d.desired.resolved(target);
		const refused =
			(await d.resolver.refusals?.({ build, campId, before, after }, ctx)) ??
			[];
		if (refused.length > 0) return { ok: false, reasons: refused };
		const delta = create(DeltaRecordSchema, {
			schemaVersion: DELTA_SCHEMA,
			deltaId: scopedDeltaId(
				scope,
				deltaIdFor({
					campId,
					buildId: target.buildId,
					intent: "rollback",
					baseSetId: current.setId,
					contentHash: after.contentHash,
				}),
			),
			campId,
			baseSetId: current.setId,
			buildId: target.buildId,
			changes: diffResolvedSets(before, after),
			openedBy: principalName(ctx.principal),
			proposal: false,
			openedAt: iso(ctx.now()),
			intent: "rollback",
		});
		if (!(await d.desired.get(asDelta(delta.deltaId)))) {
			if (delta.changes.length === 0)
				await dropRolloutDelta(current, ctx, claim);
			const opened = await openDelta(delta, ctx, claim);
			if (!opened.ok) return opened;
		}
		const known = await contractsOf(campId, await views(), ctx, claim);
		const crossed = await crossedContract(known, target.setId);
		if (crossed) {
			const refusal = crossesContract(crossed);
			await claim.run(() =>
				d.desired.reject(asDelta(delta.deltaId), refusal.reasons, ctx),
			);
			return refusal;
		}
		const verdict = await d.gate.evaluate(
			{
				intent: "rollback",
				delta,
				build,
				resolved: after,
				windows: [],
				current,
				followedContracts: followedContracts(known, target.setId),
			},
			ctx,
		);
		if (verdict.effect === "deny") {
			await claim.run(() =>
				d.desired.reject(asDelta(delta.deltaId), verdict.reasons, ctx),
			);
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.gateDenied,
						`the gate denied the rollback of Camp ${campId}`,
						"Correct the causes below; rollback goes through the same gate (I7).",
						campId,
					),
					...verdict.reasons,
				],
			};
		}
		if (windowClosed(verdict, "rollback"))
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.windowClosed,
						`a freeze forbids rollback at Camp ${campId}`,
						"Record a governed window override (`window.Overridden`), then roll back with a new idempotency key.",
						campId,
					),
				],
			};
		const sealed = sealResolved(after, {
			decision:
				verdict.effect === "allow-degraded" ? "allow-degraded" : "allow",
			decisionId: verdict.decisionId,
			obligations: verdict.obligations.map((o) => o.id),
			decidedAtMs: ctx.now(),
		});
		return claim.run(() => {
			applying();
			return d.desired.apply(
				{
					deltaId: asDelta(delta.deltaId),
					gateDecisionId: verdict.decisionId,
					resolved: sealed,
					origin: SetOrigin.ROLLBACK,
				},
				ctx,
			);
		});
	}

	async function driveCamp(
		view: PromotionView,
		campId: CampId,
		ctx: CdContext,
		all: readonly PromotionView[],
	): Promise<PromotionView> {
		const operation = operationOf(view);
		const progress = view.camps.get(campId);
		if (!progress) return view;
		if ((await execution.interrupted(campId, ctx)) !== operation)
			try {
				await advanceCamp(view, progress, ctx, all, UNCLAIMED);
				return view;
			} catch (error) {
				if (!(error instanceof CampClaimNeeded || error instanceof CampFailure))
					throw error;
			}
		const driven = await claimed(
			view.promotionId,
			campId,
			operation,
			ctx,
			async (fresh, claim) => {
				const current = fresh.camps.get(campId);
				if (!current || isClosed(fresh) || journaledFailure(fresh)) return;
				const stopOnFailure = async () => {
					const latest = await load(fresh.promotionId);
					const failure = latest && journaledFailure(latest.view);
					if (failure) throw failure;
				};
				const guarded: CampClaim = {
					...claim,
					run: async (effect) => {
						await stopOnFailure();
						return claim.run(effect);
					},
				};
				try {
					await advanceCamp(
						fresh,
						current,
						ctx,
						await rivals(campId, all),
						guarded,
					);
				} catch (error) {
					if (error instanceof CampFailure) {
						await stopOnFailure();
						await appendStep(
							fresh,
							campId,
							STEP.failed,
							error.terminal,
							ctx,
							claim,
							failureMeta(error.reasons),
						);
						await stopOnFailure();
					}
					throw error;
				}
			},
		);
		return driven ?? view;
	}

	async function advance(
		promotionId: string,
		ctx: CdContext,
		all?: readonly PromotionView[],
		allowDriverOnly = false,
	): Promise<void> {
		const loaded = await load(promotionId);
		if (!loaded) return;
		const { trigger } = loaded;
		let view = loaded.view;
		if (isClosed(view)) return;
		if (
			isDriverOnly(view.request) &&
			!allowDriverOnly &&
			!journaledFailure(view)
		)
			return;
		const everyone = all ?? (await views());
		let failure: CampFailure | undefined;
		let settled = true;
		const stopOnFailure = () => {
			failure = journaledFailure(view);
			if (failure) throw failure;
		};
		const saga = defineSaga({
			name: PROMOTION_SAGA,
			trigger: CD_EVENTS.EnvPromoteRequested,
			step: async () => {
				for (const campId of [...view.camps.keys()].map(asCamp)) {
					stopOnFailure();
					try {
						view = await driveCamp(view, campId, ctx, everyone);
					} catch (error) {
						if (error instanceof CampFailure) {
							failure = error;
							throw error;
						}
						metric(PROMOTION_METRIC.stepError, ctx.now(), {
							camp: campId,
							error: error instanceof Error ? error.name : "unknown",
						});
					}
				}
				stopOnFailure();
			},
			compensate: async (_event, _ctx, cause) => {
				const thrown =
					failure ??
					new CampFailure(
						[...view.camps.keys()][0] ?? "",
						[
							reason(
								PROMOTION_REASON.applyFailed,
								cause instanceof Error ? cause.message : String(cause),
								"Inspect the promotion journal; the group was compensated.",
								promotionId,
							),
						],
						"failed",
					);
				const compensated = await compensate(promotionId, thrown, ctx);
				if (compensated) view = compensated;
				else settled = false;
			},
		});
		await saga.run(trigger, { store: d.store, actorHost: NO_DISPATCH });
		const done =
			settled &&
			[...view.camps.values()].every(
				(c) =>
					c.terminal !== undefined &&
					(c.terminal !== "promoted" ||
						!c.steps.has(STEP.expanded) ||
						c.steps.has(STEP.contracted)),
			);
		const latest = done ? await load(promotionId) : undefined;
		if (latest && (failure || !journaledFailure(latest.view)))
			await appendOnce({
				store: d.store,
				streamId: CD_STREAMS.promotion(promotionId),
				type: SAGA_FACT.completed,
				data: toJsonValue(
					completedFact(
						promotionId,
						PromotionState[recordOf(view).state] ?? "UNSPECIFIED",
					).data,
				),
				idempotencyKey: "saga:completed",
				expectedSeq: latest.revision,
				tenant: d.tenant,
				actor: ctx.principal,
			});
	}

	async function record(
		promotionId: string,
	): Promise<PromotionRecord | undefined> {
		const loaded = await load(promotionId);
		return loaded ? recordOf(loaded.view) : undefined;
	}

	function requestFingerprint(
		input: PromoteRequest,
		intent: DeltaIntent,
		preview?: PreviewEnvironmentRecord,
	): string {
		return `sha256:${sha256Hex(
			canonicalJson({
				version: 1,
				buildId: input.buildId,
				targets: [...input.targets],
				pipeline: input.pipeline ?? "",
				node: input.node ?? "",
				sourceCampId: input.sourceCampId ?? "",
				strategy: input.strategy ?? null,
				proposal: input.proposal === true,
				...(input.driverOnly === true ? { driverOnly: true } : undefined),
				fanoutId: input.fanoutId ?? "",
				intent,
				deploymentMode: input.deploymentMode ?? "",
				previewTtlMs: preview ? preview.ttlMs.toString() : "",
				previewSourceCampId: preview ? preview.sourceCampId : "",
			}),
		)}`;
	}

	function sameRequest(
		loaded: { view: PromotionView; trigger: EventEnvelope },
		input: PromoteRequest,
		intent: DeltaIntent,
		preview?: PreviewEnvironmentRecord,
	): boolean {
		const requestMode = loaded.trigger.meta?.promotionRequestMode;
		if (
			requestMode !== undefined &&
			requestMode !== (input.requestMode ?? "manual")
		)
			return false;
		const fingerprint = loaded.trigger.meta?.promotionRequestFingerprint;
		if (fingerprint !== undefined)
			return fingerprint === requestFingerprint(input, intent, preview);
		const recorded = loaded.view.request;
		return (
			loaded.view.intent === intent &&
			recorded.buildId === input.buildId &&
			recorded.deploymentMode === (input.deploymentMode ?? "") &&
			recorded.pipeline === (input.pipeline ?? "") &&
			recorded.node === (input.node ?? "") &&
			recorded.sourceCampId === (input.sourceCampId ?? "") &&
			recorded.fanoutId === (input.fanoutId ?? "") &&
			recorded.strategy === (input.strategy ?? RolloutStrategy.UNSPECIFIED) &&
			recorded.proposal === (input.proposal === true) &&
			isDriverOnly(recorded) === (input.driverOnly === true) &&
			canonicalJson(recorded.targetCampIds) === canonicalJson(input.targets) &&
			(!preview ||
				(loaded.view.preview?.ttlMs === preview.ttlMs &&
					loaded.view.preview?.sourceCampId === preview.sourceCampId))
		);
	}

	async function unsupportedAction(
		tasks: readonly TaskDefinitionRecord[],
		targets: readonly CampId[],
	): Promise<ActionTarget | undefined> {
		for (const task of tasks)
			if (task.kind === HookKind.ACTION)
				for (const campId of targets) {
					const target = { action: task.ref, campId };
					if ((await d.actions.supports(target)) !== true) return target;
				}
		return undefined;
	}

	async function unsupportedSuite(
		policy: ParsedVerificationSpec,
		node: PipelineNodeRecord | undefined,
		tasks: readonly TaskDefinitionRecord[],
		targets: readonly CampId[],
	): Promise<SuiteTarget | undefined> {
		const suites = new Set([
			...policy.suites
				.map((item) => item.suite)
				.filter((suite) => suite !== READINESS_SUITE),
			...(node?.hooks ?? [])
				.filter((hook) => hook.kind === HookKind.SUITE)
				.map((hook) => hook.ref),
			...tasks
				.filter((task) => task.kind === HookKind.SUITE)
				.map((task) => task.ref),
		]);
		for (const suite of suites)
			for (const campId of targets)
				if ((await d.suites.supports({ suite, campId })) !== true)
					return { suite, campId };
		return undefined;
	}

	async function request(
		input: PromoteRequest,
		promotionId: PromotionId,
		ctx: CdContext,
		preview?: PreviewEnvironmentRecord,
	): Promise<Outcome<PromotionRecord>> {
		const intent: DeltaIntent =
			input.intent ?? (preview ? "preview" : "promote");
		const refusal = (
			code: string,
			message: string,
			remediation: string,
			subjectId = "",
		): Outcome<PromotionRecord> => {
			metric(PROMOTION_METRIC.refused, ctx.now(), { reason: code });
			return {
				ok: false,
				reasons: [reason(code, message, remediation, subjectId)],
			};
		};
		if (
			input.targets.length === 0 ||
			input.idempotencyKey === "" ||
			(input.deploymentMode !== undefined &&
				(intent !== "up" ||
					(input.deploymentMode !== "incremental" &&
						input.deploymentMode !== "complete"))) ||
			new Set(input.targets).size !== input.targets.length
		)
			return refusal(
				PROMOTION_REASON.invalidRequest,
				"a promotion needs distinct targets and an idempotency key",
				"Name each target Camp once and pass a stable idempotency key.",
			);
		const existing = await load(promotionId);
		if (existing) {
			return sameRequest(existing, input, intent, preview)
				? { ok: true, value: recordOf(existing.view) }
				: refusal(
						PROMOTION_REASON.idempotencyReused,
						`idempotency key ${input.idempotencyKey} already names a different promotion ${promotionId}`,
						"Use a new idempotency key for a different promotion.",
						promotionId,
					);
		}
		const build = await d.build.get(input.buildId);
		if (!build)
			return refusal(
				PROMOTION_REASON.buildUnknown,
				`Build ${input.buildId} is not recorded`,
				"Record the build (ingest or source discovery) before promoting it.",
				input.buildId,
			);
		const rail = isRail(build);
		const authz = await d.authorizer.authorize(
			rail
				? "rail.promote"
				: intent === "preview"
					? "preview.create"
					: "promote",
			{
				buildId: input.buildId,
				targets: [...input.targets],
				pipeline: input.pipeline ?? "",
				node: input.node ?? "",
				intent,
				bindle: build.manifest?.bindle ?? "",
				subject: rail ? "RAIL" : "BINDLE",
			},
			ctx,
		);
		if (authz.ok !== true) {
			metric(PROMOTION_METRIC.refused, ctx.now(), {
				reason: PROMOTION_REASON.unauthorized,
			});
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.unauthorized,
						`${principalName(ctx.principal)} may not promote`,
						"Request the promote grant from the Station's policy pack owner.",
						input.buildId,
					),
					...(authz.ok === false ? authz.reasons : []),
				],
			};
		}
		if ((await d.build.isUsable(input.buildId)) !== true)
			return refusal(
				PROMOTION_REASON.buildUnusable,
				`Build ${input.buildId} is yanked or retired`,
				"Promote other builds; yanked or retired builds never start a promotion.",
				input.buildId,
			);
		const lineaged = await lineage(input, build, intent, ctx);
		if (!lineaged.ok) {
			metric(PROMOTION_METRIC.refused, ctx.now(), {
				reason: lineaged.reasons[0]?.code ?? "",
			});
			return lineaged;
		}
		if (input.fanoutId !== undefined && input.fanoutId !== "") {
			if (!d.aggregate)
				return refusal(
					PROMOTION_REASON.fanoutAggregateUnavailable,
					"fan-out promotions need the aggregate gate",
					"Compose `createFanoutAggregateGate` into the promotion service.",
					input.fanoutId,
				);
			const aggregate = await d.aggregate.evaluate(
				{ fanoutId: input.fanoutId, build },
				ctx,
			);
			if (!aggregate.ok) {
				metric(PROMOTION_METRIC.refused, ctx.now(), {
					reason: aggregate.reasons[0]?.code ?? "",
				});
				return aggregate;
			}
		}
		const node = lineaged.value;
		if (releaseKey(storedIdempotencyKey(input)) && !d.traffic)
			return refusal(
				PROMOTION_REASON.verificationFailed,
				"Reviewed canaries require a traffic adapter.",
				"Configure weighted traffic before delivering the reviewed release.",
			);
		const policy = parseVerificationSpec(node?.verification ?? defaultSpec());
		if (!policy.ok) return policy;
		const used = tasksUsedBy(node, await tasksOf(input));
		const unsupported = await unsupportedSuite(
			policy.value,
			node,
			used,
			input.targets,
		);
		if (unsupported)
			return refusal(
				PROMOTION_REASON.suiteUnsupported,
				`No runner supports suite ${unsupported.suite} on Camp ${unsupported.campId}.`,
				"Compose a runner that supports the suite, or remove it from the node's verification and hooks.",
				unsupported.suite,
			);
		const unsupportedTask = await unsupportedAction(used, input.targets);
		if (unsupportedTask)
			return refusal(
				PROMOTION_REASON.actionUnsupported,
				`No executor supports action ${unsupportedTask.action} on Camp ${unsupportedTask.campId}.`,
				"Configure an action executor that allows the action, or remove the task from the node's hooks.",
				unsupportedTask.action,
			);
		if (!isRail(build) && d.traffic) {
			const strategy = effectiveStrategy(
				input.strategy !== undefined &&
					input.strategy !== RolloutStrategy.UNSPECIFIED
					? input.strategy
					: (node?.strategy ?? RolloutStrategy.ALL_AT_ONCE),
			);
			const stages = stagePercentsFor(strategy, stagesFor(strategy, node));
			if (!stages.ok) return stages;
			if (
				strategy !== RolloutStrategy.ALL_AT_ONCE &&
				policy.value.suites.some((item) => item.suite === READINESS_SUITE)
			)
				return refusal(
					PROMOTION_REASON.verificationFailed,
					`Verification suite ${READINESS_SUITE} is unavailable for this rollout.`,
					"Declare verification checks that this rollout strategy supports.",
					READINESS_SUITE,
				);
			if (needsTraffic(strategy)) {
				for (const campId of input.targets) {
					const lowered = lowerCamp({
						campId,
						strategy,
						offerings: await d.traffic.offerings(campId),
						fallbackForbidden: false,
					});
					if (lowered.refusal) return { ok: false, reasons: [lowered.refusal] };
				}
			}
		}
		const selection =
			node &&
			input.pipeline &&
			input.requestMode !== "automatic" &&
			!input.fanoutId
				? await d.pipelines.manualSelection?.({
						pipeline: input.pipeline,
						node: node.name,
						buildId: input.buildId,
					})
				: undefined;
		const proposal =
			input.proposal === true || authz.value.proposalOnly !== false;
		const promotion = create(PromotionRecordSchema, {
			schemaVersion: PROMOTION_SCHEMA,
			promotionId,
			buildId: input.buildId,
			sourceCampId: input.sourceCampId ?? "",
			targetCampIds: [...input.targets],
			pipeline: input.pipeline ?? "",
			node: input.node ?? "",
			state: PromotionState.QUEUED,
			requestedBy: principalName(ctx.principal),
			requestedAt: iso(ctx.now()),
			strategy: input.strategy ?? node?.strategy ?? RolloutStrategy.UNSPECIFIED,
			proposal,
			idempotencyKey: storedIdempotencyKey(input),
			fanoutId: input.fanoutId ?? "",
			subject: rail ? BuildSubject.RAIL : BuildSubject.BINDLE,
			deploymentMode: input.deploymentMode ?? "",
			gateDecisionId: "",
		});
		const events = [
			{
				type: CD_EVENTS.EnvPromoteRequested,
				data: body(PromotionRecordSchema, promotion),
				idempotencyKey: "request",
				meta: {
					promotionRequestMode: input.requestMode ?? "manual",
					...selection,
					promotionRequestFingerprint: requestFingerprint(
						input,
						intent,
						preview,
					),
				},
			},
			{
				type: SAGA_FACT.started,
				data: toJsonValue(startedFact(promotionId, intent).data),
				idempotencyKey: "saga:started",
			},
			...(preview
				? [
						{
							type: CD_EVENTS.EnvCloned,
							data: body(PreviewEnvironmentRecordSchema, preview),
							idempotencyKey: "preview:cloned",
						},
					]
				: []),
		];
		const appended = await appendAll({
			store: d.store,
			streamId: CD_STREAMS.promotion(promotionId),
			events,
			tenant: d.tenant,
			actor: ctx.principal,
		});
		if (!appended)
			return refusal(
				PROMOTION_REASON.journalConflict,
				`promotion ${promotionId} could not be journaled`,
				"Retry with the same idempotency key.",
				promotionId,
			);
		const persisted = await load(promotionId);
		if (!persisted)
			return refusal(
				PROMOTION_REASON.journalConflict,
				`promotion ${promotionId} could not be read after journaling`,
				"Retry with the same idempotency key.",
				promotionId,
			);
		if (!sameRequest(persisted, input, intent, preview))
			return refusal(
				PROMOTION_REASON.idempotencyReused,
				`idempotency key ${input.idempotencyKey} already names a different promotion ${promotionId}`,
				"Use a new idempotency key for a different promotion.",
				promotionId,
			);
		metric(PROMOTION_METRIC.requested, ctx.now(), {
			intent,
			subject: rail ? "RAIL" : "BINDLE",
			proposal: String(proposal),
		});
		await advance(promotionId, ctx);
		return {
			ok: true,
			value: (await record(promotionId)) ?? persisted.view.request,
		};
	}

	async function decide(
		promotionId: PromotionId,
		ctx: CdContext,
		denial?: string,
	): Promise<Outcome<PromotionRecord>> {
		const loaded = await load(promotionId);
		if (!loaded)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.notFound,
						`promotion ${promotionId} is not recorded`,
						"List promotions with PromotionService.list.",
						promotionId,
					),
				],
			};
		const authz = await d.authorizer.authorize("approve", { promotionId }, ctx);
		if (authz.ok === false) return authz;
		if (authz.ok !== true || authz.value.proposalOnly !== false)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.unauthorized,
						`${principalName(ctx.principal)} may only propose; approval needs a human or granted principal`,
						"Ask an operator with the approve grant (ADR-0094).",
						promotionId,
					),
				],
			};
		const waiting = [...loaded.view.camps.values()].filter(
			(p) =>
				p.terminal === undefined &&
				p.steps.has(STEP.approvalRequested) &&
				!p.steps.has(STEP.approved) &&
				!p.steps.has(STEP.approvalDenied),
		);
		if (waiting.length === 0)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.notAwaitingApproval,
						`promotion ${promotionId} is not awaiting approval`,
						"Approve only promotions in AWAITING_APPROVAL.",
						promotionId,
					),
				],
			};
		if (denial !== undefined && !denial.trim())
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.approvalDenied,
						"A reason is required for rejection.",
						"Give the operator a reason for the denial.",
						promotionId,
					),
				],
			};
		const ledger = createApprovalLedger(d);
		for (const p of waiting) {
			const by = principalName(ctx.principal);
			const result = await ledger.decide(
				{ promotionId, scope: p.campId },
				denial === undefined,
				denial === undefined ? by : `${by} — ${denial.trim()}`,
				ctx,
			);
			if (!result.ok) return result;
		}
		await advance(promotionId, ctx);
		return {
			ok: true,
			value: (await record(promotionId)) ?? recordOf(loaded.view),
		};
	}

	async function abort(
		input: Readonly<{ promotionId: PromotionId; reason: string }>,
		ctx: CdContext,
	): Promise<Outcome<PromotionRecord>> {
		const parsed = checkPromotionAbortRequest(input);
		if (!parsed.ok)
			return refuse(
				reason(
					PROMOTION_REASON.invalidRequest,
					"an abort needs a promotion id and a reason",
					"Name the promotion and say why it must stop, in at most 1024 characters.",
					input.promotionId,
				),
			);
		const { promotionId } = input;
		let loaded = ctx.tenant === d.tenant ? await load(promotionId) : undefined;
		const unknown = refuse(
			reason(
				PROMOTION_REASON.notFound,
				`promotion ${promotionId} is not recorded`,
				"List promotions with PromotionService.list.",
				promotionId,
			),
		);
		if (!loaded) return unknown;
		const authz = await d.authorizer.authorize(
			"promotion.abort",
			{ promotionId, buildId: loaded.view.request.buildId },
			ctx,
		);
		if (authz.ok === false) return authz;
		if (authz.ok !== true || authz.value.proposalOnly !== false)
			return refuse(
				reason(
					PROMOTION_REASON.unauthorized,
					`${principalName(ctx.principal)} may only propose an abort`,
					"Ask an operator with the promotion.abort grant to run it (ADR-0094).",
					promotionId,
				),
			);
		for (let attempt = 0; loaded && !isAborted(loaded.view); attempt += 1) {
			const { view, revision } = loaded;
			const campId = [...view.camps.values()].find(
				(camp) => camp.terminal === undefined,
			)?.campId;
			if (journaledFailure(view) || isClosed(view) || campId === undefined)
				return refuse(
					reason(
						PROMOTION_REASON.notInFlight,
						`promotion ${promotionId} is ${PromotionState[overallState(view)]} and has nothing left to abort`,
						"Roll the Camp back to undo a finished promotion.",
						promotionId,
					),
				);
			if (attempt === ABORT_ATTEMPTS)
				return refuse(
					reason(
						PROMOTION_REASON.journalConflict,
						`promotion ${promotionId} kept changing, so the abort was not recorded`,
						"Send the abort again.",
						promotionId,
					),
				);
			await appendOnce({
				store: d.store,
				streamId: CD_STREAMS.promotion(promotionId),
				type: SAGA_FACT.stepEmitted,
				data: toJsonValue(
					stepFact(promotionId, campId, STEP.failed, "failed").data,
				),
				idempotencyKey: `step:${campId}:${STEP.failed}`,
				meta: failureMeta([
					reason(
						PROMOTION_REASON.aborted,
						`aborted by ${principalName(ctx.principal)}: ${parsed.value.reason}`,
						"Fix the cause, then promote a build with a new idempotency key.",
						campId,
					),
				]),
				expectedSeq: revision,
				tenant: d.tenant,
				actor: ctx.principal,
			});
			loaded = await load(promotionId);
		}
		await advance(promotionId, ctx).catch((error) =>
			metric(PROMOTION_METRIC.stepError, ctx.now(), {
				camp: "",
				error: error instanceof Error ? error.name : "unknown",
			}),
		);
		const value = await record(promotionId);
		return value ? { ok: true, value } : unknown;
	}

	const releasePreviews = d.previewHost
		? createReleasePreviews(d, d.previewHost)
		: undefined;
	const service: PromotionWithPreviews = {
		releasePreviews,
		promote(input, ctx) {
			return request(
				input,
				promotionIdFor(d.tenant, input.idempotencyKey),
				ctx,
			);
		},

		async reviewRollback({ campId, toSetId }, ctx) {
			const known = await contractsOf(campId, await views(), ctx, READ_ONLY);
			const crossed = await crossedContract(known, toSetId);
			if (crossed)
				return {
					safe: false,
					...(crossed.safeSetId && { safeSetId: asSet(crossed.safeSetId) }),
				};
			return {
				safe: true,
				followedContracts: followedContracts(known, toSetId),
			};
		},

		async rollback(input, ctx) {
			const request = Object.freeze({ ...input });
			if (request.idempotencyKey === "")
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.invalidRequest,
							"a rollback needs an idempotency key",
							"Pass a stable idempotency key.",
							request.campId,
						),
					],
				};
			const rollbackId = rollbackIdFor(d.tenant, request.idempotencyKey);
			const observed = await d.desired.current(request.campId);
			const rollbackScope = {
				campId: request.campId,
				reason: request.reason,
				toSetId: request.toSetId ?? "",
				...(request.expectedCurrentBuildId !== undefined && {
					expectedCurrentBuildId: request.expectedCurrentBuildId,
				}),
			};
			if (request.expectedCurrentSetId !== undefined)
				Object.assign(rollbackScope, {
					expectedCurrentSetId: request.expectedCurrentSetId,
				});
			if (request.promotionId !== undefined)
				Object.assign(rollbackScope, { promotionId: request.promotionId });
			const fingerprint = `sha256:${sha256Hex(
				canonicalJson({
					version: 1,
					...rollbackScope,
				}),
			)}`;
			const differentRequest = (): Outcome<PromotionRecord> => ({
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.idempotencyReused,
						`idempotency key ${request.idempotencyKey} cannot be matched to this rollback`,
						"Inspect the prior rollback and use a new key for different work.",
						rollbackId,
					),
				],
			});
			const existing = await load(rollbackId);
			if (existing)
				return existing.trigger.meta?.rollbackRequestFingerprint === fingerprint
					? { ok: true, value: recordOf(existing.view) }
					: differentRequest();
			const authz = await d.authorizer.authorize(
				"rollback",
				{
					...rollbackScope,
				},
				ctx,
			);
			if (authz.ok === false) return authz;
			if (authz.ok !== true || authz.value.proposalOnly !== false)
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.unauthorized,
							`${principalName(ctx.principal)} may only propose a rollback`,
							"Ask an operator with the rollback grant to run it (ADR-0094).",
							request.campId,
						),
					],
				};
			const finished = async (): Promise<
				Outcome<PromotionRecord> | undefined
			> => {
				const completed = await load(rollbackId);
				return completed?.trigger.meta?.rollbackRequestFingerprint ===
					fingerprint
					? { ok: true, value: recordOf(completed.view) }
					: undefined;
			};
			const reviewed =
				request.toSetId !== undefined ||
				request.expectedCurrentSetId !== undefined;
			const acquired = await acquire(
				{
					campId: request.campId,
					operation: `rollback:${rollbackId}`,
					reconciles: () => reviewed,
				},
				ctx,
			);
			if (!acquired.ok)
				return (
					(await finished()) ?? {
						ok: false,
						reasons: [contended(request.campId, acquired.contention)],
					}
				);
			const { claim } = acquired;
			let resolution: CampResolution = "unchanged";
			const perform = async (): Promise<Outcome<PromotionRecord>> => {
				const completed = await finished();
				if (completed) return completed;
				const claimStream = `cd-rollback-claim-${rollbackId}`;
				const initial = await d.desired.current(request.campId);
				if (
					request.expectedCurrentBuildId !== undefined &&
					(initial?.buildId !== request.expectedCurrentBuildId ||
						initial.tenant !== d.tenant ||
						initial.campId !== request.campId)
				)
					return refuse(
						reason(
							PROMOTION_REASON.superseded,
							"The Camp no longer runs the build approved for rollback.",
							"Review the current build before requesting another rollback.",
							request.campId,
						),
					);
				if (
					request.expectedCurrentSetId !== undefined &&
					(request.expectedCurrentSetId !== (initial?.setId ?? "") ||
						(initial !== undefined &&
							(initial.tenant !== d.tenant ||
								initial.campId !== request.campId)))
				)
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								"The reviewed rollback base changed",
								"Review the active Set before requesting another rollback.",
								request.campId,
							),
						],
					};
				if (observed?.setId !== initial?.setId)
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								`the current Set of Camp ${request.campId} changed while this rollback was waiting`,
								"Review the current Set before requesting another rollback.",
								request.campId,
							),
						],
					};
				try {
					await claim.fence();
					await d.store.append(
						claimStream,
						[
							{
								type: SAGA_FACT.started,
								data: toJsonValue(startedFact(rollbackId, "rollback").data),
								meta: {
									idempotencyKey: "rollback:started",
									rollbackRequestFingerprint: fingerprint,
									rollbackBaseSetId: initial?.setId ?? "",
									rollbackExecutionProtocol: 2,
								},
							},
						],
						{ expectedSeq: 0, actor: ctx.principal, tenant: d.tenant },
					);
				} catch {}
				const reservation = (await readStream(d.store, claimStream)).find(
					(event) =>
						event.type === SAGA_FACT.started &&
						event.meta?.idempotencyKey === "rollback:started",
				);
				if (!reservation)
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								`rollback ${rollbackId} could not claim its journal`,
								"Retry with the same idempotency key.",
								rollbackId,
							),
						],
					};
				if (reservation.meta?.rollbackRequestFingerprint !== fingerprint)
					return differentRequest();
				if (reservation.meta?.rollbackExecutionProtocol !== 2)
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								`rollback ${rollbackId} predates execution fencing`,
								"Inspect and reconcile the previous rollback before starting new work.",
								rollbackId,
							),
						],
					};
				const current = await d.desired.current(request.campId);
				if (reservation.meta?.rollbackBaseSetId !== (current?.setId ?? "")) {
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								`the current Set changed after rollback ${rollbackId} was claimed`,
								"Inspect and reconcile the previous rollback before starting new work.",
								request.campId,
							),
						],
					};
				}
				const all = await views();
				for (const v of all)
					if (!isClosed(v)) await recordApplied(v, request.campId, ctx, claim);
				const latest = [...all]
					.reverse()
					.find(
						(v) =>
							!v.rolledBack &&
							(request.promotionId ?? v.promotionId) === v.promotionId &&
							v.camps.get(request.campId)?.steps.has(STEP.applied),
					);
				if (
					request.promotionId !== undefined &&
					latest?.request.subject !== BuildSubject.RAIL
				)
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.rollbackNoPredecessor,
								`promotion ${request.promotionId} bound no Rail on Camp ${request.campId}`,
								"Review the Camp's current Set and policy binding, then name what to undo.",
								request.campId,
							),
						],
					};
				const progress = latest?.camps.get(request.campId);
				let restoredBuild = current?.buildId ?? "";
				let gateDecisionId = "";
				let copied: JsonObject | undefined;
				const build = latest
					? await d.build.get(asBuild(latest.request.buildId))
					: undefined;
				const rail = build !== undefined && isRail(build);
				const keepsSet =
					request.toSetId === undefined
						? rail
						: request.toSetId === current?.setId;
				const targetSetId = request.toSetId ?? current?.predecessorSetId ?? "";
				const rollout = progress?.terminal
					? undefined
					: progress?.steps.get(STEP.rollout)?.handle;
				const oldTraffic =
					rollout && !rail ? (current?.predecessorSetId ?? "") : "";
				const asked = keepsSet ? oldTraffic : targetSetId || oldTraffic;
				const known =
					asked === ""
						? undefined
						: await contractsOf(request.campId, all, ctx, claim);
				const crossed = await crossedContract(known, asked);
				if (crossed && !keepsSet) return crossesContract(crossed);
				const keepsTraffic =
					oldTraffic !== "" &&
					(asked === oldTraffic
						? crossed
						: await crossedContract(known, oldTraffic)) !== undefined;
				const executionToken = randomUUID();
				const executions = (await readStream(d.store, claimStream)).filter(
					(event) =>
						String(event.meta?.idempotencyKey).startsWith("rollback:execution"),
				);
				const resumes =
					request.toSetId &&
					claim.interrupted === claim.operation &&
					executions.at(-1)?.meta?.rollbackCampOrigin === claim.origin;
				const attempts = resumes ? executions.length : 0;
				const executionKey =
					attempts === 0
						? "rollback:execution"
						: `rollback:execution:${attempts}`;
				const executionFact = createSagaStepEmittedEvent({
					sagaId: sagaIdOf(rollbackId),
					step: `${request.campId}|rollback-execution-claimed`,
					emittedType: "rollback execution claimed",
				});
				const matchesExecution = (event: EventEnvelope | undefined) =>
					event?.type === SAGA_FACT.stepEmitted &&
					event.meta?.idempotencyKey === executionKey &&
					event.meta?.rollbackExecutionProtocol === 2 &&
					event.meta?.rollbackRequestFingerprint === fingerprint &&
					event.meta?.rollbackBaseSetId ===
						reservation.meta?.rollbackBaseSetId &&
					isJsonString(event.meta?.rollbackExecutionToken) &&
					constantTimeEqual(event.meta?.rollbackExecutionToken, executionToken);
				let executionVerified = false;
				try {
					const claimed = await appendOnce({
						store: d.store,
						streamId: claimStream,
						type: SAGA_FACT.stepEmitted,
						data: toJsonValue(executionFact.data),
						idempotencyKey: executionKey,
						meta: {
							rollbackExecutionProtocol: 2,
							rollbackRequestFingerprint: fingerprint,
							rollbackBaseSetId: current?.setId ?? "",
							rollbackExecutionToken: executionToken,
							rollbackCampOrigin: claim.origin,
						},
						tenant: d.tenant,
						actor: ctx.principal,
						fence: claim.fence,
					});
					const stored = (await readStream(d.store, claimStream)).filter(
						(event) => event.meta?.idempotencyKey === executionKey,
					);
					executionVerified =
						stored.length === 1 &&
						matchesExecution(claimed) &&
						matchesExecution(stored[0]);
				} catch {}
				if (!executionVerified) {
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								`rollback ${rollbackId} execution is claimed or cannot be verified`,
								"Inspect and reconcile the prior attempt before starting new work.",
								rollbackId,
							),
						],
					};
				}
				const displaced = all.filter(
					(v) =>
						v !== latest &&
						claim.displaced.includes(operationOf(v)) &&
						v.camps.get(request.campId)?.terminal === undefined,
				);
				const started = () => {
					resolution = "interrupted";
				};
				const effects: CampClaim = {
					...claim,
					run: (effect) =>
						claim.run(() => {
							started();
							return effect();
						}),
				};
				const stop = async (stopped: PromotionView | undefined) => {
					if (!stopped || stopped.camps.get(request.campId)?.terminal) return;
					await appendStep(
						stopped,
						request.campId,
						STEP.compensated,
						`rollback ${rollbackId}`,
						ctx,
						claim,
					);
					await appendOutcome(
						stopped,
						request.campId,
						CD_EVENTS.EnvPromoteRejected,
						PromotionState.FAILED,
						[
							reason(
								PROMOTION_REASON.compensated,
								`rolled back by ${principalName(ctx.principal)}: ${request.reason}`,
								"Promote again when the cause is fixed.",
								request.campId,
							),
						],
						ctx,
						claim,
					);
				};
				if (latest && progress) {
					if (rail && (request.toSetId === undefined || !progress.terminal)) {
						const restored = await restoreCamp(
							latest,
							progress,
							request.reason,
							ctx,
							effects,
						);
						if (!restored.ok) {
							resolution = "unchanged";
							return restored;
						}
						restoredBuild = latest.request.buildId;
						await stop(latest);
					} else if (!progress.terminal) {
						if (rollout && !keepsTraffic)
							await effects.run(() =>
								d.rollouts.rollback(
									{ rolloutId: asRollout(rollout), reason: request.reason },
									ctx,
								),
							);
					}
				}
				if (!rail || request.toSetId !== undefined) {
					resolution = "unchanged";
					const restored = await rollbackSet(
						request.campId,
						current?.setId ?? "",
						request.toSetId,
						attempts === 0 ? rollbackId : `${rollbackId}:${attempts}`,
						ctx,
						claim,
						true,
						started,
					);
					if (!restored.ok) {
						resolution = "unchanged";
						return restored;
					}
					restoredBuild = restored.value.buildId;
					if (restored.value.setId !== current?.setId)
						copied = copyMeta(restored.value.setId, targetSetId);
					gateDecisionId = restored.value.gateDecisionId;
				}
				await stop(latest);
				for (const view of displaced) await stop(view);
				const rolled = create(PromotionRecordSchema, {
					schemaVersion: PROMOTION_SCHEMA,
					promotionId: rollbackId,
					buildId: restoredBuild,
					targetCampIds: [request.campId],
					state: PromotionState.ROLLED_BACK,
					requestedBy: principalName(ctx.principal),
					requestedAt: iso(ctx.now()),
					idempotencyKey: request.idempotencyKey,
					gateDecisionId,
					reasons: [
						reason(
							"rollback",
							request.reason,
							"Promote again when the cause is fixed.",
							request.campId,
						),
					],
					subject:
						build && isRail(build) ? BuildSubject.RAIL : BuildSubject.BINDLE,
				});
				const saved = await appendOnce({
					store: d.store,
					streamId: CD_STREAMS.promotion(rollbackId),
					type: CD_EVENTS.EnvPromoteRolledBack,
					data: body(PromotionRecordSchema, rolled),
					idempotencyKey: "rolled-back",
					meta: {
						rollbackRequestFingerprint: fingerprint,
						...copied,
					},
					fence: claim.fence,
					tenant: d.tenant,
					actor: ctx.principal,
				});
				if (!saved)
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								`rollback ${rollbackId} could not record its result`,
								"Retry with the same idempotency key.",
								rollbackId,
							),
						],
					};
				if (saved.meta?.rollbackRequestFingerprint !== fingerprint)
					return differentRequest();
				resolution = "settled";
				const persisted = await load(rollbackId);
				if (!persisted)
					return {
						ok: false,
						reasons: [
							reason(
								PROMOTION_REASON.journalConflict,
								`rollback ${rollbackId} could not be read after journaling`,
								"Retry with the same idempotency key.",
								rollbackId,
							),
						],
					};
				metric(PROMOTION_METRIC.rolledBack, ctx.now(), {
					camp: request.campId,
				});
				return { ok: true, value: recordOf(persisted.view) };
			};
			try {
				return await perform();
			} catch (error) {
				if (!(error instanceof CampClaimLost)) throw error;
				return {
					ok: false,
					reasons: [
						contended(request.campId, {
							state: "in-doubt",
							operation: `rollback:${rollbackId}`,
						}),
					],
				};
			} finally {
				await claim.release(resolution);
			}
		},

		approve(promotionId, ctx) {
			return decide(promotionId, ctx);
		},
		reject(promotionId, reason, ctx) {
			return decide(promotionId, ctx, reason);
		},
		abort,
		get(promotionId) {
			return record(promotionId);
		},

		async list(query) {
			const all = await views();
			const filtered = all
				.filter(
					(v) =>
						!query?.campId ||
						v.camps.has(query.campId) ||
						v.request.targetCampIds.includes(query.campId),
				)
				.reverse()
				.map(recordOf);
			return query?.limit !== undefined
				? filtered.slice(0, query.limit)
				: filtered;
		},

		async tick(ctx, options?: PromotionTickOptions) {
			const all = await views();
			for (const key of migrationWaits.keys())
				if (key.split("|", 1)[0] === options?.promotionId)
					migrationWaits.delete(key);
			for (const view of all) {
				if (view.rolledBack || view.sagaCompleted) continue;
				if (
					options?.promotionId !== undefined &&
					view.promotionId !== options.promotionId
				)
					continue;
				try {
					await advance(
						view.promotionId,
						ctx,
						all,
						options?.allowDriverOnly === true,
					);
				} catch (error) {
					metric(PROMOTION_METRIC.stepError, ctx.now(), {
						error: error instanceof Error ? error.name : "unknown",
					});
				}
			}
		},

		async createPreview(input, ctx) {
			const expiresAtMs = ctx.now() + input.ttlMs;
			if (
				!Number.isSafeInteger(input.ttlMs) ||
				input.ttlMs <= 0 ||
				!Number.isFinite(new Date(expiresAtMs).getTime()) ||
				input.idempotencyKey === ""
			)
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.previewInvalid,
							"a preview needs a positive TTL and an idempotency key",
							"Pass ttlMs > 0 (the node's preview_ttl_ms) and a stable key.",
							input.sourceCampId,
						),
					],
				};
			const promotionId = previewPromotionIdFor(d.tenant, input.idempotencyKey);
			const campId = previewCampIdFor(
				d.tenant,
				input.sourceCampId,
				input.idempotencyKey,
			);
			const existing = await load(promotionId);
			if (existing?.view.preview) {
				const preview = existing.view.preview;
				const same =
					preview.buildId === input.buildId &&
					preview.sourceCampId === input.sourceCampId &&
					preview.ttlMs === BigInt(input.ttlMs) &&
					preview.pipeline === (input.pipeline ?? "") &&
					preview.node === (input.node ?? "");
				return same
					? { ok: true, value: preview }
					: {
							ok: false,
							reasons: [
								reason(
									PROMOTION_REASON.idempotencyReused,
									`idempotency key ${input.idempotencyKey} already names a different preview`,
									"Use a new idempotency key for a different preview.",
									promotionId,
								),
							],
						};
			}
			const build = await d.build.get(input.buildId);
			const preview = create(PreviewEnvironmentRecordSchema, {
				campId,
				sourceCampId: input.sourceCampId,
				buildId: input.buildId,
				ttlMs: BigInt(input.ttlMs),
				expiresAt: iso(expiresAtMs),
				createdBy: principalName(ctx.principal),
				pipeline: input.pipeline ?? "",
				node: input.node ?? "",
			});
			if (build?.manifest?.source) preview.source = build.manifest.source;
			const previewRequest: Mutable<PromoteRequest> = {
				buildId: input.buildId,
				targets: [campId],
				idempotencyKey: input.idempotencyKey,
				sourceCampId: input.sourceCampId,
				intent: "preview",
			};
			if (input.pipeline !== undefined)
				previewRequest.pipeline = input.pipeline;
			if (input.node !== undefined) previewRequest.node = input.node;
			const requested = await request(
				previewRequest,
				promotionId,
				ctx,
				preview,
			);
			if (!requested.ok) return requested;
			const persisted = await load(promotionId);
			if (!persisted?.view.preview)
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.journalConflict,
							`preview ${promotionId} could not be read after journaling`,
							"Retry with the same idempotency key.",
							promotionId,
						),
					],
				};
			if (!sameRequest(persisted, previewRequest, "preview", preview))
				return {
					ok: false,
					reasons: [
						reason(
							PROMOTION_REASON.idempotencyReused,
							`idempotency key ${input.idempotencyKey} already names a different preview`,
							"Use a new idempotency key for a different preview.",
							promotionId,
						),
					],
				};
			metric(PROMOTION_METRIC.previewCreated, ctx.now(), {
				source: input.sourceCampId,
			});
			return { ok: true, value: persisted.view.preview };
		},

		async expirePreviews(ctx, closeCampId) {
			const expired: PreviewEnvironmentRecord[] = [];
			if (releasePreviews)
				for (const preview of await releasePreviews.sweep(ctx)) {
					if (preview.state === "closed" && preview.buildId)
						expired.push(previewEnvironment(preview));
				}
			for (const view of await views()) {
				const preview = view.preview;
				if (!preview || view.previewExpired) continue;
				const campId = asCamp(preview.campId);
				if (closeCampId !== undefined) {
					if (closeCampId !== campId || ctx.tenant !== d.tenant) continue;
					const grant = await d.authorizer.authorize(
						"preview.create",
						{
							buildId: preview.buildId,
							targets: [campId],
							sourceCampId: preview.sourceCampId,
							intent: "down",
						},
						ctx,
					);
					if (grant.ok !== true || grant.value.proposalOnly !== false) continue;
				} else if (
					(msOf(preview.expiresAt) ?? Number.POSITIVE_INFINITY) > ctx.now()
				)
					continue;
				let torn = false;
				await claimed(
					view.promotionId,
					campId,
					`teardown:${view.promotionId}`,
					ctx,
					async (fresh, claim) => {
						if (fresh.previewExpired) return;
						const progress = fresh.camps.get(campId);
						if (progress && progress.terminal === undefined)
							await appendOutcome(
								fresh,
								campId,
								CD_EVENTS.EnvPromoteRejected,
								PromotionState.FAILED,
								[
									reason(
										PROMOTION_REASON.previewInvalid,
										`preview ${campId} expired before it was promoted`,
										"Create a new preview with a longer TTL.",
										campId,
									),
								],
								ctx,
								claim,
							);
						const down = await teardown(campId, ctx, claim);
						if (!down.ok) {
							metric(PROMOTION_METRIC.refused, ctx.now(), {
								reason: PROMOTION_REASON.previewTeardownRefused,
								camp: campId,
							});
							return "unchanged";
						}
						const recorded = await appendOnce({
							store: d.store,
							streamId: CD_STREAMS.promotion(view.promotionId),
							type: CD_EVENTS.EnvExpired,
							data: body(PreviewEnvironmentRecordSchema, preview),
							idempotencyKey: "preview:expired",
							tenant: d.tenant,
							actor: ctx.principal,
							fence: claim.fence,
						});
						torn = recorded !== undefined;
					},
				);
				if (!torn) continue;
				metric(PROMOTION_METRIC.previewExpired, ctx.now(), {
					source: preview.sourceCampId,
				});
				expired.push(preview);
			}
			if (closeCampId === undefined && d.previewReservations) {
				const active = await service.listPreviews();
				await d.previewReservations.sweep(new Set(active.map((p) => p.campId)));
			}
			return expired;
		},

		async listPreviews() {
			const managed = releasePreviews
				? (await releasePreviews.list())
						.filter((p) => p.buildId)
						.map(previewEnvironment)
				: [];
			return (await views())
				.filter((v) => v.preview && !v.previewExpired)
				.flatMap((v) => (v.preview ? [v.preview] : []))
				.concat(managed);
		},
	};

	async function teardown(
		campId: CampId,
		ctx: CdContext,
		claim: CampClaim,
	): Promise<Outcome<true>> {
		const current = await d.desired.current(campId);
		if (!current || current.origin === SetOrigin.TEARDOWN)
			return { ok: true, value: true };
		const build = await d.build.get(asBuild(current.buildId));
		if (!build)
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.buildUnknown,
						`Build ${current.buildId} of preview ${campId} is not recorded`,
						"Restore the build record; the teardown retries on the next sweep.",
						campId,
					),
				],
			};
		const resolved = await d.resolver.resolve(
			{ build, campId, intent: "down", base: current },
			ctx,
		);
		if (!resolved.ok) return resolved;
		const delta = create(DeltaRecordSchema, {
			...resolved.value.delta,
			deltaId: scopedDeltaId(
				`${campId}|expire|${current.setId}`,
				resolved.value.delta.deltaId,
			),
		});
		if (!(await d.desired.get(asDelta(delta.deltaId)))) {
			const opened = await openDelta(delta, ctx, claim);
			if (!opened.ok) return opened;
		}
		const verdict = await d.gate.evaluate(
			{
				intent: "down",
				delta,
				build,
				resolved: resolved.value.resolved,
				windows: [],
				current,
			},
			ctx,
		);
		if (verdict.effect === "deny" || windowClosed(verdict, "down"))
			return {
				ok: false,
				reasons: [
					reason(
						PROMOTION_REASON.previewTeardownRefused,
						`teardown of preview ${campId} was refused by the gate`,
						"Fix the gate causes; the sweep retries.",
						campId,
					),
					...verdict.reasons,
				],
			};
		const sealed = sealResolved(resolved.value.resolved, {
			decision:
				verdict.effect === "allow-degraded" ? "allow-degraded" : "allow",
			decisionId: verdict.decisionId,
			obligations: verdict.obligations.map((o) => o.id),
			decidedAtMs: ctx.now(),
		});
		const applied = await claim.run(() =>
			d.desired.apply(
				{
					deltaId: asDelta(delta.deltaId),
					gateDecisionId: verdict.decisionId,
					resolved: sealed,
					origin: SetOrigin.TEARDOWN,
				},
				ctx,
			),
		);
		return applied.ok ? { ok: true, value: true } : applied;
	}

	return service;
}
