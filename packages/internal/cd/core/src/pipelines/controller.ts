import { clone, create, type JsonValue } from "@bufbuild/protobuf";
import { collectUnique } from "@hobo/core/collect-unique";
import {
	AutoPromotion,
	type BuildAvailabilityRecord,
	BuildAvailabilityRecordSchema,
	type BuildRecord,
	DepartureAction,
	type FanoutRecord,
	FanoutRecordSchema,
	FanoutState,
	type FanoutStatusRecord,
	FanoutStrategy,
	type PipelineNodeRecord,
	type PipelineRecord,
	PipelineRecordSchema,
	type PromotionRecord,
	PromotionRecordSchema,
	PromotionState,
	RolloutStrategy,
	SetOrigin,
	SetRecordSchema,
} from "../_generated/cd_pb.js";
import { CD_DEFAULTS, CD_EVENTS, CD_STREAMS } from "../events.js";
import { fanoutIdFor } from "../fanout/controller.js";
import { parseHalted, parseStarted, parseStatusFact } from "../fanout/facts.js";
import type {
	AutoPromotionHold,
	BuildId,
	BuildLedger,
	CampId,
	CdAuthorizer,
	CdBase,
	CdContext,
	ChangeWindows,
	FanoutController,
	ManualSelection,
	Outcome,
	PipelineController,
	PlacementEngine,
	PlacementSubject,
	PromoteByOriginRequest,
	PromoteRequest,
	PromotionService,
	TelemetrySink,
	TopologyReader,
} from "../ports.js";
import { canonicalJson } from "../sets/json.js";
import {
	appendOnce,
	body,
	decode,
	digestOf,
	emitCounter,
	isJsonObject,
	isJsonString,
	iso,
	jsonOf,
	principalName,
} from "../windows/journal.js";
import { CatchUpProjection } from "../windows/projection.js";
import { refuse } from "../windows/reasons.js";
import { autoPromotionBuildId } from "./auto-promotion.js";
import {
	type AvailabilityInput,
	type BuildFacts,
	buildAvailability,
	candidateStanding,
	type NodeAvailability,
	type PlacedView,
} from "./availability.js";
import {
	isPlaced,
	isPreview,
	normalizePipeline,
	subjectOf,
	topologicalOrder,
	validatePipeline,
} from "./graph.js";
import { manualHolds } from "./manual-holds.js";
import {
	buildMatchesOrigin,
	candidatesForSlot,
	effectiveSlotNode,
	pipelineKeyForSlot,
} from "./origin-slots.js";
import { PIPELINE_METRIC, PIPELINE_REASON } from "./reasons.js";

export type PlacementContextResolver = (
	input: Readonly<{ pipeline: PipelineRecord; node: PipelineNodeRecord }>,
) => Promise<
	Readonly<{ stationId: string; subject: PlacementSubject }> | undefined
>;

export type PipelineControllerDeps = CdBase & {
	readonly build: BuildLedger;
	readonly promotions: PromotionService;
	readonly placement: PlacementEngine;
	readonly fanout: FanoutController;
	readonly topology: TopologyReader;
	readonly authorizer: CdAuthorizer;
	readonly windows?: ChangeWindows | undefined;
	readonly telemetry?: TelemetrySink | undefined;
	readonly placementContext?: PlacementContextResolver | undefined;
};

export function pipelineKey(
	pipeline: string,
	node: string,
	buildId: string,
): string {
	return `pipeline:${pipeline}:${node}:${buildId}`;
}

const TERMINAL = new Set<PromotionState>([
	PromotionState.PROMOTED,
	PromotionState.ROLLED_BACK,
	PromotionState.REJECTED,
	PromotionState.FAILED,
	PromotionState.SUPERSEDED,
]);

const FANOUT_SETTLED = new Set<FanoutState>([
	FanoutState.HALTED,
	FanoutState.COMPLETED,
	FanoutState.ROLLED_BACK,
	FanoutState.SUPERSEDED,
]);

const PIPELINE_STREAM = /^cd-pipeline-(.+)$/;
const SOURCE_STREAM = /^cd-source-(.+)$/;

function pipelineDigest(record: PipelineRecord): string {
	const copy = clone(PipelineRecordSchema, record);
	copy.definedBy = "";
	return digestOf(body(PipelineRecordSchema, copy));
}

function idempotencyKeyIn(data: JsonValue | undefined): string | undefined {
	if (!isJsonObject(data)) return undefined;
	const direct = data.idempotencyKey ?? data.idempotency_key;
	if (isJsonString(direct)) return direct;
	for (const value of Object.values(data)) {
		const nested = idempotencyKeyIn(isJsonObject(value) ? value : undefined);
		if (nested) return nested;
	}
	return undefined;
}

function msOf(value: string): number {
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function newestFirst(a: BuildRecord, b: BuildRecord): number {
	const byTime = msOf(b.recordedAt) - msOf(a.recordedAt);
	if (byTime !== 0) return byTime;
	return a.buildId < b.buildId ? 1 : a.buildId > b.buildId ? -1 : 0;
}

export function fanoutWithDefaults(node: PipelineNodeRecord): FanoutRecord {
	const declared = node.fanout;
	const out = create(FanoutRecordSchema, declared ?? {});
	if (out.strategy === FanoutStrategy.UNSPECIFIED)
		out.strategy = FanoutStrategy.PROGRESSIVE_PER_GROUP;
	if (out.minSuccessMs === 0n)
		out.minSuccessMs = BigInt(CD_DEFAULTS.fanoutMinSuccessMs);
	if (out.progressDeadlineMs === 0n)
		out.progressDeadlineMs = BigInt(CD_DEFAULTS.fanoutProgressDeadlineMs);
	if (out.maxFailures === 0 && out.maxFailuresPercent === 0)
		out.maxFailuresPercent = CD_DEFAULTS.fanoutMaxFailuresPercent;
	out.rollbackOnHalt ??= CD_DEFAULTS.fanoutRollbackOnHalt;
	return out;
}

type Candidate = Readonly<{
	build: BuildRecord;
	availability: NodeAvailability;
}>;

const FANOUT_RETRY_MS = 60_000;

function qualificationKey(
	record: Readonly<{ buildId: string; pipeline: string; node: string }>,
	campId: string,
): string {
	return canonicalJson([record.buildId, record.pipeline, record.node, campId]);
}

export function createPipelineController(
	deps: PipelineControllerDeps,
): PipelineController {
	const pipelines = new Map<string, PipelineRecord>();
	const unreadable = new Set<string>();
	const recordedAvailability = new Set<string>();
	const sources = new Set<string>();
	const requestedKeys = new Map<string, "automatic" | "manual" | undefined>();
	const promotedAt = new Map<string, Map<string, number>>();
	const occupants = new Map<string, string>();
	const completedSoaks = new Map<
		string,
		Map<string, { since: number; duration: number }>
	>();
	function depart(campId: string, next: string, at: number) {
		const id = occupants.get(campId);
		if (!id || id === next) return;
		occupants.delete(campId);
		const active = promotedAt.get(id);
		const since = active?.get(campId);
		if (since === undefined) return;
		active?.delete(campId);
		const history =
			completedSoaks.get(id) ??
			new Map<string, { since: number; duration: number }>();
		const duration = at - since;
		if (duration > (history.get(campId)?.duration ?? 0))
			history.set(campId, { since, duration });
		completedSoaks.set(id, history);
	}
	const withdrawnAt = new Map<string, number>();
	const currentByNode = new Map<string, string>();
	const promotedBuildByNode = new Map<string, Map<string, true>>();
	const pins = manualHolds();
	const holdByNode = new Map<string, AutoPromotionHold>();
	type ManualPromotion = {
		buildId: string;
		heldAtMs: number;
		fanoutId?: string;
		pending: Map<string, Set<string>>;
	};
	const manualPromoteByNode = new Map<string, ManualPromotion>();
	const fanoutModeById = new Map<string, "automatic" | "manual">();
	const refusedFanouts = new Map<
		string,
		Readonly<{ retryAtMs: number; refusal: Outcome<void> }>
	>();
	type QueuedFanout = {
		buildId: string;
		heldAtMs: number;
		fanoutId: string;
	};
	const queuedFanouts = new Map<string, QueuedFanout[]>();

	function enqueueFanout(
		nodeKey: string,
		buildId: string,
		heldAtMs: number,
		fanoutId: string,
	): void {
		if (
			fanoutId === "" ||
			manualPromoteByNode.get(nodeKey)?.fanoutId === fanoutId
		)
			return;
		const queued = queuedFanouts.get(nodeKey) ?? [];
		if (queued.some((item) => item.fanoutId === fanoutId)) return;
		queued.push({ buildId, heldAtMs, fanoutId });
		queuedFanouts.set(nodeKey, queued);
	}

	function dropQueuedFanout(nodeKey: string, fanoutId: string): void {
		const queued = queuedFanouts.get(nodeKey);
		if (!queued) return;
		const rest = queued.filter((item) => item.fanoutId !== fanoutId);
		if (rest.length === 0) queuedFanouts.delete(nodeKey);
		else queuedFanouts.set(nodeKey, rest);
	}

	function installQueuedFanout(nodeKey: string): void {
		const queued = queuedFanouts.get(nodeKey);
		const next = queued?.shift();
		if (!queued || next === undefined) return;
		if (queued.length === 0) queuedFanouts.delete(nodeKey);
		manualPromoteByNode.set(nodeKey, {
			buildId: next.buildId,
			heldAtMs: next.heldAtMs,
			fanoutId: next.fanoutId,
			pending: new Map(),
		});
	}

	function rememberFanoutMode(
		fanoutId: string,
		mode: "automatic" | "manual" | undefined,
	): void {
		if (fanoutId === "" || mode === undefined) return;
		fanoutModeById.set(fanoutId, mode);
	}

	function endManualPin(nodeKey: string): void {
		manualPromoteByNode.delete(nodeKey);
		holdByNode.delete(nodeKey);
		installQueuedFanout(nodeKey);
	}

	function clearManualFanout(
		status: FanoutStatusRecord | undefined,
		state: FanoutState | undefined = status?.state,
	): void {
		if (
			!status ||
			state === undefined ||
			!FANOUT_SETTLED.has(state) ||
			status.fanoutId === "" ||
			status.pipeline === "" ||
			status.node === ""
		)
			return;
		const nodeKey = `${status.pipeline}|${status.node}`;
		pins.finish(status.fanoutId, state === FanoutState.COMPLETED);
		dropQueuedFanout(nodeKey, status.fanoutId);
		if (manualPromoteByNode.get(nodeKey)?.fanoutId !== status.fanoutId) return;
		endManualPin(nodeKey);
	}

	function forgetManualPromotion(record: PromotionRecord): void {
		pins.finish(record.promotionId, false);
		if (
			record.promotionId === "" ||
			record.pipeline === "" ||
			record.node === ""
		)
			return;
		const nodeKey = `${record.pipeline}|${record.node}`;
		const manual = manualPromoteByNode.get(nodeKey);
		if (!manual || manual.fanoutId) return;
		if (!manual.pending.delete(record.promotionId)) return;
		if (manual.pending.size === 0) endManualPin(nodeKey);
	}

	function releasePromotedCamps(
		nodeKey: string,
		buildId: string,
		campIds: readonly string[],
	): void {
		const manual = manualPromoteByNode.get(nodeKey);
		if (!manual || manual.fanoutId || manual.buildId !== buildId) return;
		for (const remaining of manual.pending.values()) {
			for (const campId of campIds) remaining.delete(campId);
		}
		for (const [promotionId, remaining] of manual.pending) {
			if (remaining.size === 0) manual.pending.delete(promotionId);
		}
		if (manual.pending.size === 0) endManualPin(nodeKey);
	}

	const metric = (
		name: string,
		atMs: number,
		attributes: Readonly<Record<string, string>>,
	) =>
		emitCounter(deps.telemetry, {
			name,
			atMs,
			attributes: { tenant: deps.tenant, ...attributes },
		});

	const projection = new CatchUpProjection(deps.store, deps.tenant, {
		[CD_EVENTS.PipelineApplied]: (event) => {
			const name = PIPELINE_STREAM.exec(event.streamId)?.[1] ?? event.streamId;
			const record = decode(PipelineRecordSchema, event.data);
			if (record && record.name === name) {
				pins.apply(record);
				pipelines.set(name, record);
				unreadable.delete(name);
				return;
			}
			pipelines.delete(name);
			unreadable.add(name);
			metric(PIPELINE_METRIC.unreadable, deps.now(), { pipeline: name });
		},
		[CD_EVENTS.PipelineBuildAvailable]: (event) => {
			const record = decode(BuildAvailabilityRecordSchema, event.data);
			if (record)
				recordedAvailability.add(
					`${record.pipeline}|${record.node}|${record.buildId}`,
				);
		},
		[CD_EVENTS.SourceDefined]: (event) => {
			const name = SOURCE_STREAM.exec(event.streamId)?.[1];
			if (name) sources.add(name);
		},
		[CD_EVENTS.FanoutStarted]: (event) => {
			const started = parseStarted(event.data);
			if (!started?.pipeline || !started.node || !started.buildId) return;
			const mode = event.meta?.promotionRequestMode;
			if (mode === "automatic") {
				rememberFanoutMode(started.fanoutId, "automatic");
				return;
			}
			if (mode === "manual") rememberFanoutMode(started.fanoutId, "manual");
			const nodeKey = `${started.pipeline}|${started.node}`;
			if (
				pins.begin(
					started.fanoutId,
					{
						pipeline: started.pipeline,
						node: started.node,
						buildId: started.buildId,
						heldAtMs: msOf(event.ts),
					},
					[],
					event.meta,
				)
			)
				return;
			const prior = manualPromoteByNode.get(nodeKey);
			if (prior?.fanoutId === started.fanoutId) return;
			if (prior) {
				enqueueFanout(
					nodeKey,
					started.buildId,
					msOf(event.ts),
					started.fanoutId,
				);
				return;
			}
			if (
				queuedFanouts
					.get(nodeKey)
					?.some((item) => item.fanoutId === started.fanoutId)
			)
				return;
			manualPromoteByNode.set(nodeKey, {
				buildId: started.buildId,
				heldAtMs: msOf(event.ts),
				fanoutId: started.fanoutId,
				pending: new Map(),
			});
		},
		[CD_EVENTS.FanoutHalted]: (event) => {
			clearManualFanout(parseHalted(event.data)?.status, FanoutState.HALTED);
		},
		[CD_EVENTS.FanoutCompleted]: (event) => {
			clearManualFanout(parseStatusFact(event.data).status);
		},
		[CD_EVENTS.FanoutRolledBack]: (event) => {
			clearManualFanout(
				parseStatusFact(event.data).status,
				FanoutState.ROLLED_BACK,
			);
		},
		[CD_EVENTS.EnvPromoteRequested]: (event) => {
			const key = idempotencyKeyIn(jsonOf(event.data));
			const storedMode = event.meta?.promotionRequestMode;
			if (key)
				requestedKeys.set(
					key,
					storedMode === "automatic" || storedMode === "manual"
						? storedMode
						: undefined,
				);
			const record = decode(PromotionRecordSchema, event.data);
			if (!record || record.pipeline === "" || record.node === "") return;
			if (record.buildId === "" || record.promotionId === "") return;
			const nodeKey = `${record.pipeline}|${record.node}`;
			const current = manualPromoteByNode.get(nodeKey);
			if (event.meta?.promotionRequestMode === "automatic") return;
			if (
				record.fanoutId !== "" &&
				(current || fanoutModeById.has(record.fanoutId))
			)
				return;
			if (
				pins.begin(
					record.promotionId,
					{
						pipeline: record.pipeline,
						node: record.node,
						buildId: record.buildId,
						heldAtMs: msOf(event.ts),
					},
					record.targetCampIds,
					event.meta,
				)
			)
				return;
			if (
				!current ||
				current.buildId !== record.buildId ||
				current.fanoutId !== (record.fanoutId || undefined)
			) {
				holdByNode.delete(nodeKey);
				const manual: ManualPromotion = {
					buildId: record.buildId,
					heldAtMs: msOf(event.ts),
					pending: new Map(),
				};
				if (record.fanoutId) manual.fanoutId = record.fanoutId;
				manualPromoteByNode.set(nodeKey, manual);
			}
			manualPromoteByNode
				.get(nodeKey)
				?.pending.set(record.promotionId, new Set(record.targetCampIds));
		},
		[CD_EVENTS.SetCreated]: (event) => {
			const set = decode(SetRecordSchema, event.data);
			if (set)
				depart(
					set.campId,
					set.origin === SetOrigin.TEARDOWN ? "" : set.buildId,
					msOf(event.ts),
				);
		},
		[CD_EVENTS.EnvPromoted]: (event) => {
			const record = decode(PromotionRecordSchema, event.data);
			if (!record || record.buildId === "") return;
			const at = msOf(event.ts);
			const byCamp =
				promotedAt.get(record.buildId) ?? new Map<string, number>();
			for (const campId of record.targetCampIds) {
				depart(campId, record.buildId, at);
				occupants.set(campId, record.buildId);
				if (!byCamp.has(campId)) byCamp.set(campId, at);
			}
			promotedAt.set(record.buildId, byCamp);
			if (record.pipeline !== "" && record.node !== "") {
				const nodeKey = `${record.pipeline}|${record.node}`;
				currentByNode.set(nodeKey, record.buildId);
				const history = promotedBuildByNode.get(nodeKey) ?? new Map();
				history.delete(record.buildId);
				history.set(record.buildId, true);
				promotedBuildByNode.set(nodeKey, history);
				pins.finish(record.promotionId, true, record.targetCampIds);
				releasePromotedCamps(nodeKey, record.buildId, record.targetCampIds);
			}
		},
		[CD_EVENTS.EnvPromoteRejected]: (event) => {
			const record = decode(PromotionRecordSchema, event.data);
			if (!record) return;
			if (record.state === PromotionState.FAILED)
				for (const campId of record.targetCampIds)
					withdrawnAt.set(qualificationKey(record, campId), msOf(event.ts));
			forgetManualPromotion(record);
		},
		[CD_EVENTS.EnvPromoteSuperseded]: (event) => {
			const record = decode(PromotionRecordSchema, event.data);
			if (!record) return;
			forgetManualPromotion(record);
		},
		[CD_EVENTS.EnvPromoteRolledBack]: (event) => {
			const record = decode(PromotionRecordSchema, event.data);
			if (!record) return;
			forgetManualPromotion(record);
		},
	});

	async function placedViews(
		pipeline: PipelineRecord,
	): Promise<Map<string, PlacedView>> {
		const out = new Map<string, PlacedView>();
		for (const node of pipeline.nodes) {
			if (!isPlaced(node)) continue;
			const qualified = await deps.fanout.qualified({
				pipeline: pipeline.name,
				node: node.name,
			});
			const decision = qualified.decision;
			if (!decision) continue;
			const declared = new Set(node.fanout?.mandatoryGroups ?? []);
			const campIds =
				decision.groups.length > 0
					? decision.groups.flatMap((group) => group.campIds)
					: decision.candidates.filter((c) => c.selected).map((c) => c.campId);
			const mandatoryCampIds = decision.groups
				.filter((group) => group.mandatory || declared.has(group.name))
				.flatMap((group) => group.campIds);
			out.set(node.name, {
				campIds: [...new Set(campIds)].sort(),
				mandatoryCampIds: [...new Set(mandatoryCampIds)].sort(),
			});
		}
		return out;
	}

	async function buildFacts(pipeline: PipelineRecord): Promise<BuildFacts[]> {
		const all = await deps.build.list({ bindle: pipeline.bindle });
		const subject = subjectOf(pipeline.subject);
		const out: BuildFacts[] = [];
		for (const build of [...all].sort(newestFirst)) {
			if (
				build.manifest?.bindle !== pipeline.bindle ||
				subjectOf(build.manifest.subject) !== subject
			)
				continue;
			const id = build.buildId as BuildId;
			const promoted = new Map(promotedAt.get(build.buildId) ?? []);
			out.push({
				build,
				usable: await deps.build.isUsable(id),
				qualifications: (await deps.build.qualifications(id)).filter(
					(record) =>
						Date.parse(record.qualifiedAt) >
						(withdrawnAt.get(qualificationKey(record, record.campId)) ??
							Number.NEGATIVE_INFINITY),
				),
				approvals: await deps.build.bypasses(id),
				promotedAt: promoted,
				completedSoaks: completedSoaks.get(build.buildId) ?? new Map(),
			});
		}
		return out;
	}

	function availabilityInputs(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		facts: readonly BuildFacts[],
		placed: ReadonlyMap<string, PlacedView>,
		nowMs: number,
	): AvailabilityInput[] {
		const collected = collectUnique(
			pipeline.nodes,
			(n) => n.name,
			() => false,
		);
		if (collected.kind === "conflict") throw collected.error;
		const nodes = collected.entries;
		return facts.map((fact) => ({
			pipeline,
			nodes,
			node,
			nowMs,
			facts: fact,
			placed,
		}));
	}

	function candidates(
		...input: Parameters<typeof availabilityInputs>
	): Candidate[] {
		return availabilityInputs(...input).flatMap((entry) => {
			const availability = buildAvailability(entry);
			return availability ? [{ build: entry.facts.build, availability }] : [];
		});
	}

	function availabilityRecord(
		pipeline: string,
		node: string,
		candidate: Candidate,
	): BuildAvailabilityRecord {
		return create(BuildAvailabilityRecordSchema, {
			pipeline,
			node,
			buildId: candidate.build.buildId,
			via: [...candidate.availability.via],
			availableAt: iso(candidate.availability.availableAtMs),
		});
	}

	async function windowsOpen(
		node: PipelineNodeRecord,
		targets: readonly string[],
		ctx: CdContext,
	): Promise<boolean> {
		if (!deps.windows) return true;
		for (const target of targets) {
			const campId = target as CampId;
			const topology = await deps.topology.camp(campId);
			const evaluation = await deps.windows.evaluate({
				campId,
				labels: topology?.labels ?? {},
				envType: topology?.envType ?? "",
				windowNames: node.windows,
				atMs: ctx.now(),
				intent: "promote",
			});
			if (!evaluation.open) return false;
		}
		return true;
	}

	async function request(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		buildId: string,
		targets: readonly string[],
		key: string,
		ctx: CdContext,
		requestMode: "automatic" | "manual" = "automatic",
	): Promise<Outcome<void>> {
		const wasRequested = requestedKeys.has(key);
		if (wasRequested) {
			const priorMode = requestedKeys.get(key);
			if (requestMode === "manual" && priorMode === undefined)
				return refuse(
					PIPELINE_REASON.conflict,
					`promotion key ${key} predates recorded request modes`,
					"Use a new idempotency key for the manual promotion.",
					key,
				);
			if (priorMode !== undefined && priorMode !== requestMode)
				return refuse(
					PIPELINE_REASON.conflict,
					`promotion key ${key} already uses a different request mode`,
					"Use a new idempotency key for the manual promotion.",
					key,
				);
			if (requestMode === "automatic") return { ok: true, value: undefined };
		}
		if (targets.length === 0)
			return refuse(
				PIPELINE_REASON.targets,
				`pipeline ${pipeline.name}/${node.name} has no promotion targets`,
				"Configure at least one target Camp before requesting a promotion.",
				node.name,
			);
		const attributes = { pipeline: pipeline.name, node: node.name };
		if (!wasRequested && !(await windowsOpen(node, targets, ctx))) {
			metric(PIPELINE_METRIC.blocked, ctx.now(), {
				...attributes,
				reason: "window-closed",
			});
			return refuse(
				PIPELINE_REASON.promotionBlocked,
				`the change window for ${pipeline.name}/${node.name} is closed`,
				"Wait for the window to open or obtain a valid override.",
				node.name,
			);
		}
		const promote: PromoteRequest = {
			buildId: buildId as BuildId,
			targets: targets.map((target) => target as CampId),
			idempotencyKey: key,
			requestMode,
			pipeline: pipeline.name,
			node: node.name,
			intent: "promote",
		};
		const withStrategy: PromoteRequest =
			node.strategy === RolloutStrategy.UNSPECIFIED
				? promote
				: { ...promote, strategy: node.strategy };
		const result = await deps.promotions.promote(withStrategy, ctx);
		if (result.ok) {
			requestedKeys.set(key, requestMode);
			metric(PIPELINE_METRIC.promotionRequested, ctx.now(), attributes);
			return { ok: true, value: undefined };
		}
		metric(PIPELINE_METRIC.promotionRefused, ctx.now(), {
			...attributes,
			code: result.reasons[0]?.code ?? "",
		});
		return result;
	}

	async function startFanout(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		buildId: string,
		ctx: CdContext,
		requestMode: "automatic" | "manual" = "automatic",
		idempotencyKey = pipelineKey(pipeline.name, node.name, buildId),
	): Promise<Outcome<void>> {
		const attributes = { pipeline: pipeline.name, node: node.name };
		const minted = fanoutIdFor(
			deps.tenant,
			pipeline.name,
			node.name,
			idempotencyKey,
		);
		const existing = await deps.fanout.list({
			pipeline: pipeline.name,
			node: node.name,
		});
		const prior = existing.find((status) => status.buildId === buildId);
		if (prior) {
			const priorMode = fanoutModeById.get(prior.fanoutId);
			if (
				prior.fanoutId === minted &&
				prior.state === FanoutState.RUNNING &&
				(priorMode === undefined || priorMode === requestMode)
			)
				return { ok: true, value: undefined };
			if (
				prior.state === FanoutState.HALTED ||
				prior.state === FanoutState.ROLLED_BACK ||
				prior.state === FanoutState.SUPERSEDED ||
				(requestMode === "manual" && prior.state === FanoutState.RUNNING)
			)
				return refuse(
					PIPELINE_REASON.promotionBlocked,
					`fan-out for ${pipeline.name}/${node.name} cannot proceed`,
					"Resolve the fan-out state before requesting this build again.",
					prior.fanoutId,
				);
			return { ok: true, value: undefined };
		}
		const refused = refusedFanouts.get(minted);
		if (requestMode === "automatic" && refused && ctx.now() < refused.retryAtMs)
			return refused.refusal;
		const context = await deps.placementContext?.({ pipeline, node });
		if (!context) {
			metric(PIPELINE_METRIC.blocked, ctx.now(), {
				...attributes,
				reason: "placement-context-missing",
			});
			return refuse(
				PIPELINE_REASON.promotionBlocked,
				`placement context for ${pipeline.name}/${node.name} is unavailable`,
				"Configure placement context before requesting the fan-out.",
				node.name,
			);
		}
		const decision = await deps.placement.decide(
			{
				placement: node.placement,
				pipeline: pipeline.name,
				node: node.name,
				stationId: context.stationId,
				subject: context.subject,
			},
			ctx,
		);
		if (!decision.ok) {
			metric(PIPELINE_METRIC.blocked, ctx.now(), {
				...attributes,
				reason: decision.reasons[0]?.code ?? "placement-refused",
			});
			return decision;
		}
		const selection =
			requestMode === "manual"
				? await manualSelection({
						pipeline: pipeline.name,
						node: node.name,
						buildId,
					})
				: undefined;
		const started = await deps.fanout.start(
			{
				pipeline: pipeline.name,
				node: node.name,
				buildId: buildId as BuildId,
				decision: decision.value,
				...(selection && { selection }),
				fanout: fanoutWithDefaults(node),
				departure:
					node.departure === DepartureAction.UNSPECIFIED
						? DepartureAction.ORPHAN_DATA
						: node.departure,
				idempotencyKey,
				requestMode,
			},
			ctx,
		);
		if (started.ok) {
			refusedFanouts.delete(minted);
			rememberFanoutMode(minted, requestMode);
			rememberFanoutMode(started.value.fanoutId, requestMode);
			metric(PIPELINE_METRIC.fanoutStarted, ctx.now(), attributes);
			return { ok: true, value: undefined };
		}
		metric(PIPELINE_METRIC.blocked, ctx.now(), {
			...attributes,
			reason: started.reasons[0]?.code ?? "fanout-refused",
		});
		refusedFanouts.set(minted, {
			retryAtMs: ctx.now() + FANOUT_RETRY_MS,
			refusal: started,
		});
		return started;
	}

	async function promoteCandidate(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		candidate: Candidate,
		ctx: CdContext,
		slotName?: string,
	): Promise<void> {
		const buildId = candidate.build.buildId;
		const key = slotName
			? pipelineKeyForSlot(
					pipelineKey(pipeline.name, node.name, buildId),
					slotName,
				)
			: pipelineKey(pipeline.name, node.name, buildId);
		if (candidate.availability.lineage) {
			if (isPlaced(node))
				await startFanout(pipeline, node, buildId, ctx, "automatic", key);
			else await request(pipeline, node, buildId, node.campIds, key, ctx);
			return;
		}
		for (const campId of candidate.availability.approvedCampIds)
			await request(
				pipeline,
				node,
				buildId,
				[campId],
				`${key}:approval:${campId}`,
				ctx,
			);
	}

	async function matchNode(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		facts: readonly BuildFacts[],
		ctx: CdContext,
		slotName?: string,
		slotCandidates?: readonly Candidate[],
	): Promise<void> {
		const attributes = { pipeline: pipeline.name, node: node.name };
		const allowed = slotCandidates
			? new Set(slotCandidates.map((candidate) => candidate.build.buildId))
			: undefined;
		let stable: string | undefined;
		let domain: readonly string[];
		let settled: ReadonlySet<string>;
		if (isPlaced(node)) {
			const qualified = await deps.fanout.qualified({
				pipeline: pipeline.name,
				node: node.name,
			});
			const qualifiedStable = qualified.stableBuildId;
			stable =
				qualifiedStable && (!allowed || allowed.has(qualifiedStable))
					? qualifiedStable
					: undefined;
			const decision = qualified.decision;
			domain = decision
				? decision.groups.length > 0
					? decision.groups.flatMap((group) => group.campIds)
					: decision.candidates.filter((c) => c.selected).map((c) => c.campId)
				: [];
			settled = new Set<string>(qualified.qualifiedCampIds);
		} else {
			const newest = facts.find(
				(fact) =>
					fact.usable &&
					(!allowed || allowed.has(fact.build.buildId)) &&
					fact.qualifications.some(
						(q) => q.pipeline === pipeline.name && q.node === node.name,
					),
			);
			stable = newest?.build.buildId;
			domain = node.campIds;
			settled = new Set(
				newest?.qualifications
					.filter((q) => q.pipeline === pipeline.name && q.node === node.name)
					.map((q) => q.campId) ?? [],
			);
		}
		if (!stable) return;
		if (!(await deps.build.isUsable(stable as BuildId))) return;
		const fanouts = isPlaced(node)
			? await deps.fanout.list({ pipeline: pipeline.name, node: node.name })
			: [];
		if (fanouts.some((status) => status.state === FanoutState.HALTED)) {
			metric(PIPELINE_METRIC.blocked, ctx.now(), {
				...attributes,
				reason: "fanout-halted",
			});
			return;
		}
		const running = fanouts.filter(
			(status) => status.state === FanoutState.RUNNING,
		);
		if (running.some((status) => status.buildId === stable)) return;
		const busy = new Set(
			running.flatMap((status) => [...status.pending, ...status.inFlight]),
		);
		for (const campId of [...new Set(domain)].sort()) {
			if (settled.has(campId) || busy.has(campId)) continue;
			const history = await deps.promotions.list({ campId: campId as CampId });
			if (history.some((promotion) => !TERMINAL.has(promotion.state))) continue;
			if (
				history.some(
					(promotion) =>
						promotion.buildId === stable &&
						promotion.state !== PromotionState.SUPERSEDED,
				)
			)
				continue;
			const baseKey = pipelineKey(pipeline.name, node.name, stable);
			const key = slotName ? pipelineKeyForSlot(baseKey, slotName) : baseKey;
			await request(
				pipeline,
				node,
				stable,
				[campId],
				`${key}:match:${campId}`,
				ctx,
			);
		}
	}

	async function stableBuildForMatchNode(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		facts: readonly BuildFacts[],
	): Promise<string | undefined> {
		if (node.autoPromotion !== AutoPromotion.MATCH_NODE) return undefined;
		if (!isPlaced(node))
			return facts.find(
				(fact) =>
					fact.usable &&
					fact.qualifications.some(
						(qualification) =>
							qualification.pipeline === pipeline.name &&
							qualification.node === node.name,
					),
			)?.build.buildId;
		return (
			await deps.fanout.qualified({
				pipeline: pipeline.name,
				node: node.name,
			})
		).stableBuildId;
	}

	function currentUpstreamBuild(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		facts: readonly BuildFacts[],
		slotName?: string,
	): string | undefined {
		const upstream = node.fromNodes[0];
		if (!upstream) return undefined;
		const key = `${pipeline.name}|${upstream}`;
		if (!slotName) return currentByNode.get(key);
		const slot = node.originSlots.find((item) => item.name === slotName);
		if (!slot) return undefined;
		const history = promotedBuildByNode.get(key);
		if (!history) return undefined;
		const collected = collectUnique(
			facts,
			(fact) => fact.build.buildId,
			() => false,
		);
		if (collected.kind === "conflict") throw collected.error;
		const byId = collected.entries;
		for (const buildId of [...history.keys()].reverse()) {
			const fact = byId.get(buildId);
			if (!fact) return undefined;
			if (
				slot.fromSources.some((source) =>
					buildMatchesOrigin(fact.build, source),
				)
			)
				return buildId;
		}
		return undefined;
	}

	async function manualSelection(
		input: Readonly<{ pipeline: string; node: string; buildId: string }>,
	): Promise<ManualSelection> {
		await projection.catchUp();
		const pipeline = pipelines.get(input.pipeline);
		const node = pipeline?.nodes.find((n) => n.name === input.node);
		const manual: ManualSelection = {
			promotionSlot: "",
			promotionAction: "manual",
		};
		if (!pipeline || !node) return manual;
		const facts = await buildFacts(pipeline);
		const selected = facts.find((f) => f.build.buildId === input.buildId);
		if (!selected) return manual;
		const slot = node.originSlots.find((s) =>
			s.fromSources.some((source) =>
				buildMatchesOrigin(selected.build, source),
			),
		);
		if (!slot && node.originSlots.length) return manual;
		const policy = slot ? effectiveSlotNode(node, slot) : node;
		if (
			policy.autoPromotion === AutoPromotion.DISABLED ||
			policy.autoPromotion === AutoPromotion.UNSPECIFIED
		)
			return manual;
		const list = candidates(
			pipeline,
			node,
			facts,
			await placedViews(pipeline),
			deps.now(),
		);
		const lane = slot ? candidatesForSlot(list, slot) : list;
		const eligible = new Set(lane.map((c) => c.build.buildId));
		const stable = await stableBuildForMatchNode(
			pipeline,
			policy,
			facts.filter((f) => eligible.has(f.build.buildId)),
		);
		const current = currentUpstreamBuild(pipeline, node, facts, slot?.name);
		const byNode = new Map<string, string>();
		if (current) byNode.set(`${pipeline.name}|${node.fromNodes[0]}`, current);
		const candidate = autoPromotionBuildId(
			pipeline,
			policy,
			lane,
			byNode,
			stable,
		);
		return {
			promotionSlot: slot?.name ?? "",
			promotionAction: candidate === input.buildId ? "resume" : "pin",
		};
	}

	async function refreshAutoPromotionHolds(ctx: CdContext): Promise<void> {
		for (const [nodeKey, manual] of manualPromoteByNode) {
			const split = nodeKey.indexOf("|");
			if (split <= 0) continue;
			const pipelineName = nodeKey.slice(0, split);
			const nodeName = nodeKey.slice(split + 1);
			const pipeline = pipelines.get(pipelineName);
			const node = pipeline?.nodes.find((n) => n.name === nodeName);
			if (!pipeline || !node) continue;
			const facts = await buildFacts(pipeline);
			const placed = await placedViews(pipeline);
			const list = candidates(pipeline, node, facts, placed, ctx.now());
			const slots = node.originSlots ?? [];
			const lanes = slots.length
				? slots.map((slot) => ({
						node: effectiveSlotNode(node, slot),
						list: candidatesForSlot(list, slot),
						slot: slot.name,
					}))
				: [{ node, list, slot: undefined }];
			let competing = false;
			for (const lane of lanes) {
				const allowed = new Set(lane.list.map((c) => c.build.buildId));
				const laneFacts = lane.slot
					? facts.filter((fact) => allowed.has(fact.build.buildId))
					: facts;
				let stable = await stableBuildForMatchNode(
					pipeline,
					lane.node,
					laneFacts,
				);
				if (lane.slot && stable && !allowed.has(stable)) stable = undefined;
				const laneCurrent = new Map(currentByNode);
				const upstream = lane.node.fromNodes[0];
				if (lane.slot && upstream) {
					const key = `${pipeline.name}|${upstream}`;
					const current = currentUpstreamBuild(
						pipeline,
						lane.node,
						facts,
						lane.slot,
					);
					if (current) laneCurrent.set(key, current);
					else laneCurrent.delete(key);
				}
				const autoId = autoPromotionBuildId(
					pipeline,
					lane.node,
					lane.list,
					laneCurrent,
					stable,
				);
				if (autoId !== undefined && manual.buildId !== autoId) {
					competing = true;
					break;
				}
			}
			if (!competing) continue;
			if (holdByNode.has(nodeKey)) continue;
			const hold: AutoPromotionHold = Object.freeze({
				pipeline: pipeline.name,
				node: node.name,
				buildId: manual.buildId,
				heldAtMs: manual.heldAtMs,
			});
			holdByNode.set(nodeKey, hold);
			metric(PIPELINE_METRIC.autoPromotionHeld, ctx.now(), {
				pipeline: pipeline.name,
				node: node.name,
				buildId: manual.buildId,
			});
		}
	}

	async function runAutoPromotion(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		list: readonly Candidate[],
		facts: readonly BuildFacts[],
		ctx: CdContext,
		slotName?: string,
	): Promise<void> {
		switch (node.autoPromotion) {
			case AutoPromotion.NEWEST: {
				const newest = list[0];
				if (newest)
					await promoteCandidate(pipeline, node, newest, ctx, slotName);
				break;
			}
			case AutoPromotion.MATCH_UPSTREAM: {
				const current = currentUpstreamBuild(pipeline, node, facts, slotName);
				const match = list.find(
					(candidate) =>
						candidate.build.buildId === current &&
						candidate.availability.lineage,
				);
				if (match) await promoteCandidate(pipeline, node, match, ctx, slotName);
				break;
			}
			case AutoPromotion.MATCH_NODE:
				await matchNode(
					pipeline,
					node,
					facts,
					ctx,
					slotName,
					slotName ? list : undefined,
				);
				break;
			default:
				break;
		}
	}

	async function recordAvailable(
		pipeline: PipelineRecord,
		node: PipelineNodeRecord,
		list: readonly Candidate[],
		ctx: CdContext,
	): Promise<void> {
		for (const candidate of list) {
			const marker = `${pipeline.name}|${node.name}|${candidate.build.buildId}`;
			if (recordedAvailability.has(marker)) continue;
			const event = await appendOnce({
				store: deps.store,
				streamId: CD_STREAMS.pipeline(pipeline.name),
				type: CD_EVENTS.PipelineBuildAvailable,
				data: body(
					BuildAvailabilityRecordSchema,
					availabilityRecord(pipeline.name, node.name, candidate),
				),
				idempotencyKey: `available:${node.name}:${candidate.build.buildId}`,
				tenant: deps.tenant,
				actor: ctx.principal,
			});
			if (event) {
				recordedAvailability.add(marker);
				metric(PIPELINE_METRIC.buildAvailable, ctx.now(), {
					pipeline: pipeline.name,
					node: node.name,
					via: candidate.availability.via.join(","),
				});
			}
		}
	}

	return {
		async apply(record, ctx) {
			const atMs = ctx.now();
			const refused = (outcome: Extract<Outcome<never>, { ok: false }>) => {
				metric(PIPELINE_METRIC.refused, atMs, {
					pipeline: record.name,
					code: outcome.reasons[0]?.code ?? "",
				});
				return outcome;
			};
			await projection.catchUp();
			const camps = new Map(
				(await deps.topology.camps()).map((camp) => [
					String(camp.campId),
					camp,
				]),
			);
			const placements = new Map();
			for (const node of record.nodes) {
				if (!isPlaced(node)) continue;
				const placement = await deps.placement.get(node.placement);
				if (placement) placements.set(node.placement, placement);
			}
			const subject = subjectOf(record.subject);
			const owner = [...pipelines.values()].find(
				(p) =>
					p.bindle === record.bindle &&
					subjectOf(p.subject) === subject &&
					p.name !== record.name,
			);
			const problems = validatePipeline(record, {
				camps,
				sources,
				placements,
				bindleOwner: owner?.name,
			});
			if (problems.length > 0) return refused({ ok: false, reasons: problems });

			const decision = await deps.authorizer.authorize(
				"pipeline.apply",
				{ pipeline: record.name, bindle: record.bindle },
				ctx,
			);
			if (!decision.ok)
				return refused({
					ok: false,
					reasons: [
						...refuse(
							PIPELINE_REASON.unauthorized,
							"pipeline.apply was not authorized",
							"Ask a principal holding pipeline.apply, or adjust the delivery policy pack.",
							record.name,
						).reasons,
						...decision.reasons,
					],
				});
			if (decision.value.proposalOnly)
				return refused(
					refuse(
						PIPELINE_REASON.proposalOnly,
						`${principalName(ctx.principal)} may only propose pipeline.apply`,
						"A granted principal must apply the proposal (ADR-0094).",
						record.name,
					),
				);

			const normalized = normalizePipeline(
				record,
				principalName(ctx.principal),
			);
			const digest = pipelineDigest(normalized);
			const current = pipelines.get(record.name);
			if (current && pipelineDigest(current) === digest)
				return { ok: true, value: current };
			const event = await appendOnce({
				store: deps.store,
				streamId: CD_STREAMS.pipeline(record.name),
				type: CD_EVENTS.PipelineApplied,
				data: body(PipelineRecordSchema, normalized),
				idempotencyKey: `applied:${digest}`,
				tenant: deps.tenant,
				actor: ctx.principal,
			});
			if (!event)
				return refused(
					refuse(
						PIPELINE_REASON.conflict,
						`could not append to ${CD_STREAMS.pipeline(record.name)} (concurrent writer or store unavailable)`,
						"Retry the command; it is idempotent.",
						record.name,
					),
				);
			await projection.catchUp();
			metric(PIPELINE_METRIC.applied, atMs, { pipeline: record.name });
			return { ok: true, value: pipelines.get(record.name) ?? normalized };
		},

		async get(name) {
			await projection.catchUp();
			return pipelines.get(name);
		},

		async list() {
			await projection.catchUp();
			return [...pipelines.values()].sort((a, b) =>
				a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
			);
		},

		async available(input) {
			await projection.catchUp();
			const pipeline = pipelines.get(input.pipeline);
			const node = pipeline?.nodes.find((n) => n.name === input.node);
			if (!pipeline || !node) return [];
			const facts = await buildFacts(pipeline);
			const placed = await placedViews(pipeline);
			return candidates(pipeline, node, facts, placed, deps.now()).map(
				(candidate) => availabilityRecord(pipeline.name, node.name, candidate),
			);
		},

		async candidates(input) {
			await projection.catchUp();
			const pipeline = pipelines.get(input.pipeline);
			const node = pipeline?.nodes.find((n) => n.name === input.node);
			if (!pipeline || !node) return [];
			return availabilityInputs(
				pipeline,
				node,
				await buildFacts(pipeline),
				await placedViews(pipeline),
				deps.now(),
			).flatMap((entry) => {
				const standing = candidateStanding(entry);
				const { buildId, alias } = entry.facts.build;
				return standing ? [{ buildId, alias, ...standing }] : [];
			});
		},

		manualSelection,
		async autoPromotionHolds() {
			await projection.catchUp();
			return [...holdByNode.values(), ...pins.list()].sort((a, b) => {
				const byPipe =
					a.pipeline < b.pipeline ? -1 : a.pipeline > b.pipeline ? 1 : 0;
				if (byPipe !== 0) return byPipe;
				return a.node < b.node ? -1 : a.node > b.node ? 1 : 0;
			});
		},

		async promoteByOrigin(input: PromoteByOriginRequest, ctx) {
			await projection.catchUp();
			await refreshAutoPromotionHolds(ctx);
			const pipeline = pipelines.get(input.pipeline);
			const node = pipeline?.nodes.find((n) => n.name === input.node);
			if (!pipeline || !node)
				return {
					ok: false,
					reasons: refuse(
						PIPELINE_REASON.unknownUpstream,
						`pipeline ${input.pipeline} has no node ${input.node}`,
						"Apply the pipeline first, or name an existing node.",
						input.pipeline,
					).reasons,
				};
			const facts = await buildFacts(pipeline);
			const placed = await placedViews(pipeline);
			const list = candidates(pipeline, node, facts, placed, ctx.now());
			const slot = node.originSlots.find((s) =>
				s.fromSources.includes(input.origin),
			);
			const selected = slot ? effectiveSlotNode(node, slot) : node;
			const matches = list.filter(({ build }) =>
				buildMatchesOrigin(build, input.origin),
			);
			const current = currentUpstreamBuild(pipeline, node, facts, slot?.name);
			const stable = await stableBuildForMatchNode(
				pipeline,
				selected,
				facts.filter((f) => buildMatchesOrigin(f.build, input.origin)),
			);
			const match =
				selected.autoPromotion === AutoPromotion.MATCH_UPSTREAM
					? matches.find(
							(c) => c.build.buildId === current && c.availability.lineage,
						)
					: selected.autoPromotion === AutoPromotion.MATCH_NODE
						? matches.find((c) => c.build.buildId === stable)
						: matches[0];
			if (!match)
				return {
					ok: false,
					reasons: refuse(
						PIPELINE_REASON.originBuildUnavailable,
						`no build available to ${input.pipeline}/${input.node} via ${input.origin}`,
						"Wait for ingest from that source, or use origin: manifest and related pseudo-sources for pushed builds.",
						input.origin,
					).reasons,
				};
			const buildId = match.build.buildId;
			const key =
				input.idempotencyKey ||
				`origin:${pipeline.name}:${node.name}:${buildId}`;
			if (match.availability.lineage) {
				const result = isPlaced(node)
					? await startFanout(pipeline, node, buildId, ctx, "manual", key)
					: await request(
							pipeline,
							node,
							buildId,
							node.campIds,
							key,
							ctx,
							"manual",
						);
				if (!result.ok) return result;
			} else {
				if (match.availability.approvedCampIds.length === 0)
					return refuse(
						PIPELINE_REASON.originBuildUnavailable,
						`no approved Camps can receive ${buildId}`,
						"Wait for a qualifying approval or choose another build.",
						buildId,
					);
				for (const campId of match.availability.approvedCampIds) {
					const result = await request(
						pipeline,
						node,
						buildId,
						[campId],
						`${key}:approval:${campId}`,
						ctx,
						"manual",
					);
					if (!result.ok) return result;
				}
			}
			return { ok: true, value: { buildId } };
		},

		async tick(ctx) {
			await projection.catchUp();
			await refreshAutoPromotionHolds(ctx);
			for (const name of [...pipelines.keys()].sort()) {
				const pipeline = pipelines.get(name);
				const order = pipeline ? topologicalOrder(pipeline) : undefined;
				if (!pipeline || !order) continue;
				const facts = await buildFacts(pipeline);
				const placed = await placedViews(pipeline);
				for (const nodeName of order) {
					const node = pipeline.nodes.find((n) => n.name === nodeName);
					if (!node) continue;
					const list = candidates(pipeline, node, facts, placed, ctx.now());
					await recordAvailable(pipeline, node, list, ctx);
					if (isPreview(node)) continue;
					if (
						pins.blocked(pipeline.name, node.name) ||
						holdByNode.has(`${pipeline.name}|${node.name}`)
					)
						continue;
					const originSlots = node.originSlots ?? [];
					if (originSlots.length > 0) {
						for (const slot of originSlots) {
							if (pins.blocked(pipeline.name, node.name, slot.name)) continue;
							const slotList = candidatesForSlot(list, slot);
							const slotNode = effectiveSlotNode(node, slot);
							if (
								slotNode.autoPromotion === AutoPromotion.DISABLED ||
								slotNode.autoPromotion === AutoPromotion.UNSPECIFIED
							)
								continue;
							await runAutoPromotion(
								pipeline,
								slotNode,
								slotList,
								facts,
								ctx,
								slot.name,
							);
						}
						continue;
					}
					await runAutoPromotion(pipeline, node, list, facts, ctx);
				}
			}
		},
	};
}
