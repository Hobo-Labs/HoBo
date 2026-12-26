import type { DurableEventStore } from "@hobo/core";
import {
	compareCodeUnits,
	compareInstants,
	parseInstant,
} from "@hobo/core/order";
import {
	ArtifactKind,
	BuildAvailabilityRecordSchema,
	BuildBypassedRecordSchema,
	BuildQualifiedRecordSchema,
	type BuildRecord,
	BuildRecordSchema,
	type CampStatusRecord,
	CampStatusRecordSchema,
	ComplianceRecordSchema,
	ConditionStatus,
	type FailoverRecord,
	FailoverRecordSchema,
	FanoutStatusRecordSchema,
	type PipelineNodeRecord,
	PipelineRecordSchema,
	PlacementDecisionRecordSchema,
	PromotionRecordSchema,
	PromotionState,
	ReconcileObservationRecordSchema,
	SetRecordSchema,
} from "../_generated/cd_pb.js";
import { parseDigest } from "../artifacts/digest.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import type {
	BuildId,
	CampId,
	CampTopology,
	CampView,
	ContinuousDelivery,
	Digest,
	Outcome,
} from "../ports.js";
import { observedDrift } from "../reconcile/drift.js";
import { type DeliveryActions, openProposals } from "./delivery-actions.js";
import { serviceRefusal } from "./errors.js";
import {
	type NodeDeliverySnapshot,
	readDeliverySnapshot,
	readNodeDelivery,
} from "./node-delivery.js";
import type { CdReadRoute, ConditionFilter, TaintFilter } from "./routes.js";
import { PROMOTIONS_MAX_LIMIT } from "./routes.js";
import { recordJson, type WireValue } from "./wire.js";

export type DurableStoreReader = Pick<DurableEventStore, "read" | "readAll">;

export type ViewDeps = Readonly<{
	cd: Pick<
		ContinuousDelivery,
		| "pipelines"
		| "build"
		| "promotions"
		| "desired"
		| "inventory"
		| "placement"
		| "fanout"
		| "failover"
		| "posture"
		| "verification"
	> &
		Partial<
			Pick<ContinuousDelivery, "artifacts"> &
				Readonly<{ deliveryActions: Pick<DeliveryActions, "proposals"> }>
		>;
	store: DurableStoreReader;
	topology:
		| Readonly<{ camp(campId: CampId): Promise<CampTopology | undefined> }>
		| undefined;
}>;

type Route<K extends CdReadRoute["kind"]> = Extract<CdReadRoute, { kind: K }>;

function asCampId(campId: string): CampId {
	return campId as CampId;
}

async function currentOf(d: ViewDeps, campId: string) {
	const set = await d.cd.desired.current(asCampId(campId));
	return { campId, buildId: set?.buildId, setId: set?.setId };
}

function placementCamps(
	decisionGroups: readonly Readonly<{ campIds: readonly string[] }>[],
): string[] {
	return [...new Set(decisionGroups.flatMap((g) => g.campIds))].sort();
}

async function nodeView(
	d: ViewDeps,
	pipeline: string,
	node: PipelineNodeRecord,
	snapshot: NodeDeliverySnapshot,
): Promise<WireValue> {
	const available = await d.cd.pipelines.available({
		pipeline,
		node: node.name,
	});
	const edges = {
		fromSources: [...node.fromSources],
		fromNodes: [...node.fromNodes],
	};
	const availableJson = available.map((a) =>
		recordJson(BuildAvailabilityRecordSchema, a),
	);
	const read = async (campIds: readonly string[]) => {
		const camps = await Promise.all(campIds.map((c) => currentOf(d, c)));
		return {
			camps,
			delivery: await readNodeDelivery(
				d.cd,
				{ pipeline, node, camps },
				snapshot,
			),
		};
	};
	if (node.placement === "") {
		return {
			name: node.name,
			edges,
			available: availableJson,
			...(await read(node.campIds)),
		};
	}
	const q = await d.cd.fanout.qualified({ pipeline, node: node.name });
	const campIds = q.decision
		? placementCamps(q.decision.groups)
		: [...q.qualifiedCampIds].sort();
	return {
		name: node.name,
		edges,
		placement: node.placement,
		decisionId: q.decision?.decisionId,
		qualified: {
			campIds: [...q.qualifiedCampIds],
			buildId: q.stableBuildId,
		},
		available: availableJson,
		...(await read(campIds)),
	};
}

export async function pipelineView(
	d: ViewDeps,
	r: Route<"pipeline">,
): Promise<Outcome<WireValue>> {
	const pipeline = await d.cd.pipelines.get(r.name);
	if (!pipeline)
		return serviceRefusal("not-found", `no pipeline named ${r.name}`, r.name);
	const [snapshot, proposals] = await Promise.all([
		readDeliverySnapshot(d.cd),
		d.cd.deliveryActions?.proposals() ?? [],
	]);
	const nodes: WireValue[] = [];
	for (const node of pipeline.nodes)
		nodes.push(await nodeView(d, pipeline.name, node, snapshot));
	return {
		ok: true,
		value: {
			pipeline: recordJson(PipelineRecordSchema, pipeline),
			nodes,
			proposals: openProposals(proposals, pipeline.bindle),
		},
	};
}

const TIMELINE_ORDER = [
	"recorded",
	"promotion",
	"qualified",
	"approved",
	"yanked",
	"retired",
] as const;

type TimelineKind = (typeof TIMELINE_ORDER)[number];

export type TimelineEntry = Readonly<{
	at: string;
	kind: TimelineKind;
	campId: string | undefined;
	detail: WireValue;
}>;

export function compareTimelineEntries(
	left: TimelineEntry,
	right: TimelineEntry,
): number {
	return (
		compareInstants(parseInstant(left.at), parseInstant(right.at)) ||
		TIMELINE_ORDER.indexOf(left.kind) - TIMELINE_ORDER.indexOf(right.kind) ||
		compareCodeUnits(left.campId ?? "", right.campId ?? "")
	);
}

export function compareFailoversNewestFirst(
	left: Pick<FailoverRecord, "updatedAt" | "failoverId">,
	right: Pick<FailoverRecord, "updatedAt" | "failoverId">,
): number {
	return (
		compareInstants(
			parseInstant(right.updatedAt),
			parseInstant(left.updatedAt),
		) || compareCodeUnits(left.failoverId, right.failoverId)
	);
}

const JOURNAL_KINDS = new Map<string, TimelineKind>([
	[CD_EVENTS.BuildYanked, "yanked"],
	[CD_EVENTS.BuildRetired, "retired"],
]);

async function findBuild(
	d: ViewDeps,
	idOrAlias: string,
): Promise<BuildRecord | undefined> {
	const byId = await d.cd.build.get(idOrAlias as BuildId);
	return byId ?? (await d.cd.build.getByAlias(idOrAlias));
}

const REPLACES_BUILD_LABEL = "hobo.cd/replaces-build";

export async function buildCustody(
	d: ViewDeps,
	route: Route<"buildCustody">,
): Promise<Outcome<WireValue>> {
	const build = await findBuild(d, route.idOrAlias);
	if (!build)
		return serviceRefusal(
			"not-found",
			"Build custody record was not found",
			"build",
		);
	const digest = parseDigest(build.buildId);
	if (digest === undefined)
		return serviceRefusal(
			"not-found",
			"Build custody record was not found",
			"build",
		);
	let withdrawn = false;
	let expired = false;
	for await (const event of d.store.read(CD_STREAMS.build(digest))) {
		if (event.type === CD_EVENTS.BuildYanked) withdrawn = true;
		if (event.type === CD_EVENTS.BuildRetired) expired = true;
	}

	const manifest = build.manifest;
	const provenance = manifest?.provenance ?? [];
	const subjects = new Map<Digest, Set<string>>();
	const addSubject = (value: string, kind: string) => {
		const artifactDigest = parseDigest(value);
		if (artifactDigest === undefined) return;
		const kinds = subjects.get(artifactDigest) ?? new Set<string>();
		kinds.add(kind);
		subjects.set(artifactDigest, kinds);
	};
	for (const artifact of manifest?.artifacts ?? []) {
		addSubject(artifact.digest, ArtifactKind[artifact.kind] ?? "UNSPECIFIED");
		if (artifact.mediaType === "application/vnd.hobo.pack-manifest.v1+json")
			addSubject(artifact.digest, "PACK");
	}
	for (const evidence of provenance)
		addSubject(evidence.statementDigest, "RELEASE_EVIDENCE");
	const artifacts = [];
	for (const [artifactDigest, kinds] of subjects) {
		let journaled = false;
		for await (const event of d.store.read(
			CD_STREAMS.artifact(artifactDigest),
		)) {
			if (event.type === CD_EVENTS.ArtifactStored) journaled = true;
			if (event.type === CD_EVENTS.ArtifactDeleted) journaled = false;
		}
		const present = await d.cd.artifacts
			?.has(artifactDigest)
			.catch(() => false);
		artifacts.push({
			digest: artifactDigest,
			kinds: [...kinds].sort(),
			disposition: withdrawn
				? "withdrawn"
				: expired
					? "expired"
					: present
						? "retained"
						: "unavailable",
			bytesAvailable: present === true,
			journaled,
			provenanceDigests: [
				...new Set(
					provenance
						.filter((evidence) =>
							evidence.subjectDigests.includes(artifactDigest),
						)
						.map((evidence) => parseDigest(evidence.statementDigest))
						.filter((value) => value !== undefined),
				),
			].sort(),
		});
	}

	const previousId = parseDigest(manifest?.labels[REPLACES_BUILD_LABEL] ?? "");
	const previous =
		previousId === undefined || previousId === digest
			? undefined
			: await findBuild(d, previousId);
	const successors =
		manifest === undefined
			? []
			: await d.cd.build.list({
					bindle: manifest.bindle,
					labels: { [REPLACES_BUILD_LABEL]: digest },
					limit: 100,
				});
	const replacementBuildIds = successors
		.map((entry) => parseDigest(entry.buildId))
		.filter((value) => value !== undefined && value !== digest)
		.sort();
	return {
		ok: true,
		value: {
			buildId: digest,
			withdrawn,
			expired,
			replacesBuildId:
				previous?.manifest && previous.manifest.bindle === manifest?.bindle
					? previousId
					: undefined,
			replacementBuildIds,
			artifacts,
		},
	};
}

export async function buildTimeline(
	d: ViewDeps,
	r: Route<"build">,
): Promise<Outcome<WireValue>> {
	const build = await findBuild(d, r.idOrAlias);
	if (!build)
		return serviceRefusal(
			"not-found",
			`no build with id or alias ${r.idOrAlias}`,
			r.idOrAlias,
		);
	const id = build.buildId as BuildId;
	const entries: TimelineEntry[] = [
		{
			at: build.recordedAt,
			kind: "recorded",
			campId: undefined,
			detail: { by: build.recordedBy },
		},
	];
	for await (const event of d.store.read(CD_STREAMS.build(id))) {
		const kind = JOURNAL_KINDS.get(event.type);
		if (kind)
			entries.push({
				at: event.ts,
				kind,
				campId: undefined,
				detail: { type: event.type, by: event.actor.id },
			});
	}
	for (const q of await d.cd.build.qualifications(id)) {
		entries.push({
			at: q.qualifiedAt,
			kind: "qualified",
			campId: q.campId,
			detail: recordJson(BuildQualifiedRecordSchema, q),
		});
	}
	for (const a of await d.cd.build.bypasses(id)) {
		entries.push({
			at: a.approvedAt,
			kind: "approved",
			campId: a.campId,
			detail: recordJson(BuildBypassedRecordSchema, a),
		});
	}
	for (const p of await d.cd.promotions.list({ limit: PROMOTIONS_MAX_LIMIT })) {
		if (p.buildId !== id) continue;
		for (const campId of p.targetCampIds) {
			entries.push({
				at: p.requestedAt,
				kind: "promotion",
				campId,
				detail: {
					promotionId: p.promotionId,
					state: PromotionState[p.state] ?? "UNSPECIFIED",
					pipeline: p.pipeline,
					node: p.node,
				},
			});
		}
	}
	entries.sort(compareTimelineEntries);
	const camps = [
		...new Set(entries.flatMap((e) => (e.campId ? [e.campId] : []))),
	].sort();
	return {
		ok: true,
		value: {
			build: recordJson(BuildRecordSchema, build),
			camps,
			timeline: entries,
		},
	};
}

export async function promotionsView(
	d: ViewDeps,
	r: Route<"promotions">,
): Promise<Outcome<WireValue>> {
	const rows = await d.cd.promotions.list(
		r.campId === undefined
			? { limit: r.limit }
			: { campId: r.campId, limit: r.limit },
	);
	return {
		ok: true,
		value: {
			promotions: rows
				.slice(0, r.limit)
				.map((p) => recordJson(PromotionRecordSchema, p)),
		},
	};
}

export async function campStatusView(
	d: ViewDeps,
	r: Route<"campStatus">,
): Promise<Outcome<WireValue>> {
	const [current, observation, inventory] = await Promise.all([
		d.cd.desired.current(r.campId),
		d.cd.desired.status(r.campId),
		d.cd.inventory.status(r.campId),
	]);
	if (!current && !observation && !inventory)
		return serviceRefusal(
			"not-found",
			`no Camp ${r.campId} in desired state or inventory`,
			r.campId,
		);
	return {
		ok: true,
		value: {
			campId: r.campId,
			current: current && recordJson(SetRecordSchema, current),
			drift: observedDrift(observation),
			observation:
				observation &&
				recordJson(ReconcileObservationRecordSchema, observation),
			inventory: inventory && recordJson(CampStatusRecordSchema, inventory),
		},
	};
}

function matchesCondition(
	status: CampStatusRecord,
	f: ConditionFilter,
): boolean {
	const c = status.conditions.find((x) => x.type === f.type);
	if (!c) return f.status === ConditionStatus.UNKNOWN;
	return c.status === f.status;
}

function matchesTaint(status: CampStatusRecord, f: TaintFilter): boolean {
	return status.taints.some((t) =>
		"effect" in f ? t.effect === f.effect : t.key === f.key,
	);
}

function campJson(view: CampView): WireValue {
	return {
		topology: view.topology,
		status: recordJson(CampStatusRecordSchema, view.status),
	};
}

export async function campsView(
	d: ViewDeps,
	r: Route<"camps">,
): Promise<Outcome<WireValue>> {
	const views = await d.cd.inventory.list(
		r.set === undefined ? undefined : { campSets: [r.set] },
	);
	const { taint, condition } = r;
	const filtered = views
		.filter((v) => taint === undefined || matchesTaint(v.status, taint))
		.filter(
			(v) => condition === undefined || matchesCondition(v.status, condition),
		)
		.sort((a, b) => a.topology.campId.localeCompare(b.topology.campId));
	return { ok: true, value: { camps: filtered.map(campJson) } };
}

export async function campInventoryView(
	d: ViewDeps,
	r: Route<"campInventory">,
): Promise<Outcome<WireValue>> {
	const [status, topology] = await Promise.all([
		d.cd.inventory.status(r.campId),
		d.topology?.camp(r.campId),
	]);
	if (!status && !topology)
		return serviceRefusal(
			"not-found",
			`no Camp ${r.campId} in the inventory`,
			r.campId,
		);
	return {
		ok: true,
		value: {
			campId: r.campId,
			topology,
			status: status && recordJson(CampStatusRecordSchema, status),
		},
	};
}

export async function placementDecisionView(
	d: ViewDeps,
	r: Route<"placementDecision">,
): Promise<Outcome<WireValue>> {
	const decision = await d.cd.placement.decision(r.decisionId);
	if (!decision || decision.placement !== r.placement) {
		return serviceRefusal(
			"not-found",
			`no decision ${r.decisionId} for placement ${r.placement}`,
			r.decisionId,
		);
	}
	return {
		ok: true,
		value: { decision: recordJson(PlacementDecisionRecordSchema, decision) },
	};
}

export async function fanoutView(
	d: ViewDeps,
	r: Route<"fanout">,
): Promise<Outcome<WireValue>> {
	const fanout = await d.cd.fanout.get(r.fanoutId);
	if (!fanout)
		return serviceRefusal("not-found", `no fan-out ${r.fanoutId}`, r.fanoutId);
	return {
		ok: true,
		value: { fanout: recordJson(FanoutStatusRecordSchema, fanout) },
	};
}

export async function failoversView(
	d: ViewDeps,
	r: Route<"failovers">,
): Promise<Outcome<WireValue>> {
	const rows = await d.cd.failover.list(
		r.state === undefined ? undefined : { state: r.state },
	);
	const sorted = [...rows].sort(compareFailoversNewestFirst);
	return {
		ok: true,
		value: {
			failovers: sorted.map((f) => recordJson(FailoverRecordSchema, f)),
		},
	};
}

export async function complianceView(
	d: ViewDeps,
	r: Route<"compliance">,
): Promise<Outcome<WireValue>> {
	const campIds =
		r.campId !== undefined
			? [r.campId]
			: (await d.cd.inventory.list()).map((v) => v.topology.campId).sort();
	const out: WireValue[] = [];
	for (const campId of campIds) {
		for (const record of await d.cd.posture.compliance(campId)) {
			if (r.railDigest !== undefined && record.railDigest !== r.railDigest)
				continue;
			out.push(recordJson(ComplianceRecordSchema, record));
		}
	}
	return { ok: true, value: { compliance: out } };
}
