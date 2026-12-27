import { create } from "@bufbuild/protobuf";
import {
	createResolvedDeploymentSet,
	DEPLOYMENT_PLAN_SCHEMA,
	type ResolvedDeploymentSet,
} from "@hobo/control-plane";
import type { JsonObject, PrincipalRef } from "@hobo/core";
import {
	type BuildAvailabilityRecord,
	BuildAvailabilityRecordSchema,
	type BuildBypassedRecord,
	BuildBypassedRecordSchema,
	type BuildQualifiedRecord,
	BuildQualifiedRecordSchema,
	type BuildRecord,
	BuildRecordSchema,
	BuildSubject,
	type DeltaDecisionRecord,
	DeltaDecisionRecordSchema,
	type DeltaRecord,
	DeltaRecordSchema,
	type PipelineNodeRecord,
	PipelineNodeRecordSchema,
	type PipelineRecord,
	PipelineRecordSchema,
	type PolicyBindingRecord,
	PolicyBindingRecordSchema,
	PolicyMode,
	type ProvenanceRef,
	type ReconcileObservationRecord,
	type RolloutPlanRecord,
	RolloutPlanRecordSchema,
	RolloutStrategy,
	type SetRecord,
	SetRecordSchema,
	type TaskDefinitionRecord,
	type VerificationResultRecord,
	VerificationResultRecordSchema,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import { deltaIdFor, diffResolvedSets } from "../../src/adapters/planning.js";
import type {
	ActionExecutor,
	ActionProgress,
	ActionRequest,
	ActionTarget,
	BuildId,
	BuildLedger,
	CampId,
	CampPolicy,
	CdAction,
	CdAuthorizer,
	CdContext,
	DeltaId,
	DeltaLedger,
	DeployGate,
	DesiredStateReader,
	GateVerdict,
	NotificationPort,
	OtelMetricPoint,
	OtelSpan,
	Outcome,
	PipelineController,
	RolloutId,
	RolloutOrchestrator,
	RolloutSnapshot,
	RolloutStatus,
	RolloutTrials,
	RunbookExecutor,
	SetId,
	SetResolver,
	SuiteTarget,
	TelemetrySink,
	VerificationEngine,
	VerificationId,
	VerifyPort,
	WindowEvaluation,
} from "../../src/ports.js";
import { reason } from "../../src/promotion/reasons.js";
import { T0, TENANT } from "./store.js";

const iso = (ms: number) => new Date(ms).toISOString();

export class RecordingTelemetry implements TelemetrySink {
	readonly points: OtelMetricPoint[] = [];
	async spans(_spans: readonly OtelSpan[]): Promise<void> {}
	async metrics(points: readonly OtelMetricPoint[]): Promise<void> {
		this.points.push(...points);
	}
	named(name: string): OtelMetricPoint[] {
		return this.points.filter((point) => point.name === name);
	}
}

export class RecordingAuthorizer implements CdAuthorizer {
	readonly calls: {
		action: CdAction;
		subject: JsonObject;
		principal: PrincipalRef;
	}[] = [];
	readonly deny = new Set<CdAction>();
	async authorize(action: CdAction, subject: JsonObject, ctx: CdContext) {
		this.calls.push({ action, subject, principal: ctx.principal });
		if (this.deny.has(action))
			return {
				ok: false as const,
				reasons: [
					reason("authz-denied", `${action} denied`, "ask for the grant"),
				],
			};
		return {
			ok: true as const,
			value: {
				decisionId: `authz-${this.calls.length}`,
				proposalOnly: ctx.principal.kind === "agent",
			},
		};
	}
}

export function digest(seed: string): `sha256:${string}` {
	return `sha256:${seed.padEnd(64, "0").slice(0, 64)}`;
}

export class FakeBuild implements BuildLedger {
	readonly records = new Map<string, BuildRecord>();
	readonly unusable = new Set<string>();
	readonly bypassList: BuildBypassedRecord[] = [];
	readonly qualifiedList: BuildQualifiedRecord[] = [];

	add(
		id: string,
		options: {
			subject?: BuildSubject;
			labels?: Record<string, string>;
			provenance?: ProvenanceRef[];
			bindle?: string;
			artifactDigest?: string;
			declarationHash?: string;
		} = {},
	): BuildRecord {
		const record = create(BuildRecordSchema, {
			buildId: id,
			alias: `alias-${id}`,
			recordedAt: iso(T0),
			manifest: {
				bindle: options.bindle ?? "acme/shop",
				declarationHash:
					options.declarationHash ?? digest(`d${id.replace(/[^0-9a-f]/g, "")}`),
				subject: options.subject ?? BuildSubject.BINDLE,
				labels: options.labels ?? {},
				provenance: options.provenance ?? [],
				artifacts:
					options.subject === BuildSubject.RAIL
						? []
						: [
								{
									name: "web",
									digest:
										options.artifactDigest ??
										digest(`a${id.replace(/[^0-9a-f]/g, "")}`),
									coordinate: `oci://registry.example/web@${options.artifactDigest ?? digest(`a${id.replace(/[^0-9a-f]/g, "")}`)}`,
								},
							],
			},
		});
		this.records.set(id, record);
		return record;
	}

	bypassFor(buildId: string, campId: string, expiresAtMs: number): void {
		this.bypassList.push(
			create(BuildBypassedRecordSchema, {
				buildId,
				campId,
				approvedBy: "user:ops",
				expiresAt: iso(expiresAtMs),
			}),
		);
	}

	async record(): Promise<never> {
		throw new Error("not used");
	}
	async yank(): Promise<never> {
		throw new Error("not used");
	}
	async bypass(): Promise<never> {
		throw new Error("not used");
	}
	async qualify(
		input: Readonly<{
			buildId: BuildId;
			campId: CampId;
			pipeline: string;
			node: string;
			result: VerificationResultRecord;
		}>,
	): Promise<Outcome<BuildQualifiedRecord>> {
		if (input.result.verdict !== VerificationVerdict.PASS)
			return {
				ok: false,
				reasons: [reason("not-pass", "only PASS qualifies", "verify again")],
			};
		const record = create(BuildQualifiedRecordSchema, {
			buildId: input.buildId,
			campId: input.campId,
			pipeline: input.pipeline,
			node: input.node,
			verificationId: input.result.verificationId,
		});
		this.qualifiedList.push(record);
		return { ok: true, value: record };
	}
	async get(id: BuildId) {
		return this.records.get(id);
	}
	async getByAlias() {
		return undefined;
	}
	async isUsable(id: BuildId) {
		return this.records.has(id) && !this.unusable.has(id);
	}
	async qualifications(id: BuildId) {
		return this.qualifiedList.filter((q) => q.buildId === id);
	}
	async bypasses(id: BuildId) {
		return this.bypassList.filter((a) => a.buildId === id);
	}
	async list() {
		return [...this.records.values()];
	}
	async retire() {
		return [];
	}
}

export function pipelineNode(
	name: string,
	fields: Parameters<typeof create<typeof PipelineNodeRecordSchema>>[1] = {},
): PipelineNodeRecord {
	const node = create(PipelineNodeRecordSchema, fields);
	node.name = name;
	return node;
}

export function defineReleaseCanaries(pipelines: FakePipelines) {
	const selectors = {
		pipeline: "shop",
		stagingNode: "staging",
		productionNode: "production",
	};
	const canary = (name: string, camp: string) =>
		pipelineNode(name, {
			campIds: [camp],
			strategy: RolloutStrategy.CANARY,
			verification: {
				probes: [
					{ name: "probe", urlRef: "https://example.com", intervalMs: 60000n },
				],
			},
		});
	pipelines.define(selectors.pipeline, [
		canary(selectors.stagingNode, "stage"),
		canary(selectors.productionNode, "prod"),
	]);
	for (const node of [selectors.stagingNode, selectors.productionNode])
		pipelines.makeAvailable(selectors.pipeline, node, "f1");
	return selectors;
}

export class FakePipelines implements PipelineController {
	readonly pipelines = new Map<string, PipelineRecord>();
	readonly availability = new Map<string, string[]>();

	define(
		name: string,
		nodes: PipelineNodeRecord[],
		subject = BuildSubject.BINDLE,
		tasks: TaskDefinitionRecord[] = [],
	): void {
		this.pipelines.set(
			name,
			create(PipelineRecordSchema, {
				name,
				bindle: "acme/shop",
				nodes,
				subject,
				tasks,
			}),
		);
	}
	makeAvailable(pipeline: string, node: string, buildId: string): void {
		const key = `${pipeline}|${node}`;
		this.availability.set(key, [
			...(this.availability.get(key) ?? []),
			buildId,
		]);
	}
	async apply(): Promise<never> {
		throw new Error("not used");
	}
	async get(name: string) {
		return this.pipelines.get(name);
	}
	async list() {
		return [...this.pipelines.values()];
	}
	async available(
		input: Readonly<{ pipeline: string; node: string }>,
	): Promise<readonly BuildAvailabilityRecord[]> {
		return (this.availability.get(`${input.pipeline}|${input.node}`) ?? []).map(
			(buildId) =>
				create(BuildAvailabilityRecordSchema, {
					pipeline: input.pipeline,
					node: input.node,
					buildId,
					via: ["upstream"],
				}),
		);
	}
	async tick() {}
	async autoPromotionHolds() {
		return [];
	}
	async promoteByOrigin(): ReturnType<PipelineController["promoteByOrigin"]> {
		return { ok: false, reasons: [] };
	}
}

type StoredSet = { set: SetRecord; resolved: ResolvedDeploymentSet };

export class FakeDesired implements DesiredStateReader, DeltaLedger {
	constructor(private readonly now: () => number = () => 0) {}
	readonly sets = new Map<string, StoredSet>();
	readonly currentByCamp = new Map<string, string>();
	readonly deltas = new Map<
		string,
		{
			delta: DeltaRecord;
			status: "open" | "applied" | "rejected";
			setId?: string;
		}
	>();
	readonly applied: {
		deltaId: string;
		gateDecisionId: string;
		origin: number;
		resolved: ResolvedDeploymentSet;
	}[] = [];
	private nextSet = 1;

	seed(
		campId: string,
		buildId: string,
		resolved: ResolvedDeploymentSet,
	): SetRecord {
		return this.mint(campId, buildId, resolved, "seed", 1);
	}

	private mint(
		campId: string,
		buildId: string,
		resolved: ResolvedDeploymentSet,
		gateDecisionId: string,
		origin: number,
	): SetRecord {
		const predecessor = this.currentByCamp.get(campId) ?? "";
		const set = create(SetRecordSchema, {
			tenant: TENANT,
			setId: `set_${this.nextSet}`,
			campId,
			buildId,
			planHash: resolved.planHash,
			contentHash: resolved.contentHash,
			predecessorSetId: predecessor,
			gateDecisionId,
			origin,
			createdAt: new Date(this.now()).toISOString(),
		});
		this.nextSet += 1;
		this.sets.set(set.setId, { set, resolved });
		this.currentByCamp.set(campId, set.setId);
		return set;
	}

	async current(campId: CampId) {
		const id = this.currentByCamp.get(campId);
		return id ? this.sets.get(id)?.set : undefined;
	}
	get(setId: SetId): Promise<SetRecord | undefined>;
	get(deltaId: DeltaId): Promise<DeltaRecord | undefined>;
	async get(id: string): Promise<SetRecord | DeltaRecord | undefined> {
		if (id.startsWith("set_")) return this.sets.get(id)?.set;
		return this.deltas.get(id)?.delta;
	}
	async history(campId: CampId) {
		return [...this.sets.values()]
			.filter((s) => s.set.campId === campId)
			.map((s) => s.set);
	}
	async resolved(set: SetRecord) {
		const stored = this.sets.get(set.setId);
		if (!stored) throw new Error(`resolved-set-missing ${set.setId}`);
		return stored.resolved;
	}
	readonly observed = new Map<string, ReconcileObservationRecord>();
	async status(campId: string) {
		return this.observed.get(campId);
	}
	async *changes(): AsyncIterable<never> {}
	async open(delta: DeltaRecord): Promise<Outcome<DeltaRecord>> {
		const overlapping = [...this.deltas.values()].find(
			(d) =>
				d.delta.campId === delta.campId &&
				d.status === "open" &&
				d.delta.deltaId !== delta.deltaId,
		);
		if (overlapping)
			return {
				ok: false,
				reasons: [
					reason(
						"delta-overlap",
						`Camp ${delta.campId} has open Delta ${overlapping.delta.deltaId}`,
						"apply or reject it",
					),
				],
			};
		if (!this.deltas.has(delta.deltaId))
			this.deltas.set(delta.deltaId, { delta, status: "open" });
		return { ok: true, value: delta };
	}
	async update(delta: DeltaRecord): Promise<Outcome<DeltaRecord>> {
		return { ok: true, value: delta };
	}
	async apply(
		input: Readonly<{
			deltaId: DeltaId;
			gateDecisionId: string;
			resolved: ResolvedDeploymentSet;
			origin: number;
		}>,
	): Promise<Outcome<SetRecord>> {
		const entry = this.deltas.get(input.deltaId);
		if (!entry)
			return {
				ok: false,
				reasons: [reason("delta-unknown", "unknown Delta", "open it")],
			};
		if (entry.status === "applied" && entry.setId)
			return { ok: true, value: (this.sets.get(entry.setId) as StoredSet).set };
		if (entry.status !== "open")
			return {
				ok: false,
				reasons: [reason("delta-closed", "Delta is closed", "open a new one")],
			};
		const base = this.currentByCamp.get(entry.delta.campId);
		const before = base ? this.sets.get(base)?.resolved : undefined;
		const diff = diffResolvedSets(before, input.resolved);
		if (
			JSON.stringify(diff.map((c) => [c.resource, c.kind])) !==
			JSON.stringify(entry.delta.changes.map((c) => [c.resource, c.kind]))
		)
			return {
				ok: false,
				reasons: [
					reason(
						"delta-diff-mismatch",
						"resolved set does not match the Delta",
						"recompute",
					),
				],
			};
		if (input.resolved.gatekeeper.gatekeeperDecisionId !== input.gateDecisionId)
			return {
				ok: false,
				reasons: [
					reason(
						"set-not-approved",
						"resolved set is not sealed by the gate decision",
						"seal it",
					),
				],
			};
		const set = this.mint(
			entry.delta.campId,
			entry.delta.buildId,
			input.resolved,
			input.gateDecisionId,
			input.origin,
		);
		entry.status = "applied";
		entry.setId = set.setId;
		this.applied.push({
			deltaId: input.deltaId,
			gateDecisionId: input.gateDecisionId,
			origin: input.origin,
			resolved: input.resolved,
		});
		return { ok: true, value: set };
	}
	async reject(deltaId: DeltaId) {
		const entry = this.deltas.get(deltaId);
		if (entry?.status === "applied")
			throw new Error(`delta ${deltaId} was applied as ${entry.setId}`);
		if (entry) entry.status = "rejected";
	}
	async pending(campId: CampId): Promise<DeltaRecord | undefined> {
		return [...this.deltas.values()].find(
			(d) => d.delta.campId === campId && d.status === "open",
		)?.delta;
	}
	async decision(deltaId: DeltaId): Promise<DeltaDecisionRecord | undefined> {
		const entry = this.deltas.get(deltaId);
		return entry && entry.status !== "open"
			? create(DeltaDecisionRecordSchema, {
					deltaId,
					setId: entry.setId ?? "",
				})
			: undefined;
	}
}

export function resolvedFor(
	campId: string,
	provider: string,
	image = "web",
	tenant = "acme",
): ResolvedDeploymentSet {
	return createResolvedDeploymentSet({
		tenant,
		environment: campId,
		campId,
		plan: {
			schema: DEPLOYMENT_PLAN_SCHEMA,
			resources: [
				{
					name: "web",
					port: "compute",
					provider,
					deps: [],
					realizationParameters: { image },
				},
				{ name: "db", port: "kv", provider, deps: [] },
			],
			dependencyOrder: ["db", "web"],
			objective: image,
		},
		matches: [
			{
				resource: "web",
				providerId: provider,
				port: "compute",
				rationale: `${provider} matched compute`,
			},
			{
				resource: "db",
				providerId: provider,
				port: "kv",
				rationale: `${provider} matched kv`,
			},
		],
		gatekeeper: {
			decision: "allow",
			gatekeeperDecisionId: "pending",
			obligations: [],
			decidedAt: iso(0),
		},
	});
}

export class FakeResolver implements SetResolver {
	readonly providers = new Map<string, string>();
	readonly calls: {
		campId: string;
		intent: string;
		deploymentMode?: "incremental" | "complete";
	}[] = [];
	refuse: string | undefined;
	constructor(private readonly desired: FakeDesired) {}
	async resolve(input: Parameters<SetResolver["resolve"]>[0], ctx: CdContext) {
		const call: (typeof this.calls)[number] = {
			campId: input.campId,
			intent: input.intent,
		};
		if (input.deploymentMode !== undefined)
			call.deploymentMode = input.deploymentMode;
		this.calls.push(call);
		if (this.refuse)
			return {
				ok: false as const,
				reasons: [
					reason(this.refuse, "resolver refused", "fix topology", input.campId),
				],
			};
		const base = input.base ?? (await this.desired.current(input.campId));
		const before = base ? await this.desired.resolved(base) : undefined;
		const resolved =
			input.intent === "down"
				? createResolvedDeploymentSet({
						tenant: "acme",
						environment: input.campId,
						campId: input.campId,
						plan: {
							schema: DEPLOYMENT_PLAN_SCHEMA,
							resources: [],
							dependencyOrder: [],
							objective: "x",
						},
						matches: [],
						gatekeeper: {
							decision: "allow",
							gatekeeperDecisionId: "pending",
							obligations: [],
							decidedAt: iso(0),
						},
					})
				: resolvedFor(
						input.campId,
						this.providers.get(input.campId) ?? "alpha",
						input.build.buildId,
					);
		let infrastructureDiff = [] as ReturnType<typeof diffResolvedSets>;
		if (input.sourceCampId) {
			const source = await this.desired.current(input.sourceCampId);
			if (source)
				infrastructureDiff = diffResolvedSets(
					await this.desired.resolved(source),
					resolved,
				);
		}
		const delta = create(DeltaRecordSchema, {
			deltaId: deltaIdFor({
				campId: input.campId,
				buildId: input.build.buildId,
				intent: input.intent,
				baseSetId: base?.setId ?? "",
				contentHash: resolved.contentHash,
			}),
			campId: input.campId,
			baseSetId: base?.setId ?? "",
			buildId: input.build.buildId,
			changes: diffResolvedSets(before, resolved),
			infrastructureDiff,
			openedBy: `${ctx.principal.kind}:${ctx.principal.id}`,
			intent: input.intent,
		});
		return { ok: true as const, value: { resolved, delta } };
	}
}

export class FakeGate implements DeployGate {
	readonly calls: Parameters<DeployGate["evaluate"]>[0][] = [];
	effect: GateVerdict["effect"] = "allow";
	denyCamps = new Set<string>();
	window: WindowEvaluation = {
		open: true,
		rollbackAllowed: true,
		activeFreezes: [],
		overrides: [],
	};
	async evaluate(
		input: Parameters<DeployGate["evaluate"]>[0],
	): Promise<GateVerdict> {
		this.calls.push(input);
		const effect = this.denyCamps.has(input.delta.campId)
			? "deny"
			: this.effect;
		return {
			decisionId: `gate-${this.calls.length}`,
			effect,
			obligations: [],
			reasons:
				effect === "deny"
					? [
							reason(
								"policy-denied",
								"denied by policy",
								"change the declaration",
								input.delta.campId,
							),
						]
					: [],
			window: this.window,
		};
	}
}

export class FakeRollouts implements RolloutOrchestrator {
	passingVerificationFor?: NonNullable<
		RolloutOrchestrator["passingVerificationFor"]
	>;
	readonly trials: RolloutTrials = {
		live: async () => undefined,
		target: async () => undefined,
		outcome: async () => undefined,
		void: async () => "voided",
		reduce: async () => false,
		restore: async () => "superseded",
	};
	readonly plans: RolloutPlanRecord[] = [];
	readonly rollbacks: string[] = [];
	status: RolloutStatus = "promoted";
	statusByCamp = new Map<string, RolloutStatus>();
	async plan(
		input: Parameters<RolloutOrchestrator["plan"]>[0],
		_ctx?: CdContext,
	): Promise<Outcome<RolloutPlanRecord>> {
		const plan = create(RolloutPlanRecordSchema, {
			rolloutId: `rollout-${this.plans.length + 1}`,
			promotionId: input.promotion.promotionId,
			strategy: input.promotion.strategy,
			stagePercents: [...input.stagePercents],
			targetCampIds: [...input.promotion.targetCampIds],
		});
		this.plans.push(plan);
		return { ok: true, value: plan };
	}
	async run(plan: RolloutPlanRecord): Promise<RolloutSnapshot> {
		return this.snapshot(plan.rolloutId);
	}
	private snapshot(rolloutId: string): RolloutSnapshot {
		const plan = this.plans.find((p) => p.rolloutId === rolloutId);
		const status =
			this.statusByCamp.get(plan?.targetCampIds[0] ?? "") ?? this.status;
		return {
			rolloutId: rolloutId as RolloutId,
			status,
			stageIndex: 0,
			percent: status === "promoted" ? 100 : 5,
			reasons: [],
		};
	}
	async rollback(
		input: Readonly<{ rolloutId: RolloutId }>,
	): Promise<RolloutSnapshot> {
		this.rollbacks.push(input.rolloutId);
		return {
			...this.snapshot(input.rolloutId),
			status: "rolled-back",
			percent: 0,
		};
	}
	async get(rolloutId: RolloutId) {
		return this.plans.some((p) => p.rolloutId === rolloutId)
			? this.snapshot(rolloutId)
			: undefined;
	}
	async tick() {}
}

export class FakeVerification implements VerificationEngine {
	readonly started: {
		campId: string;
		buildId: string;
		cohortAware: boolean;
	}[] = [];
	verdict = VerificationVerdict.PASS;
	verdictByCamp = new Map<string, VerificationVerdict>();
	pending = false;
	async start(
		input: Parameters<VerificationEngine["start"]>[0],
	): Promise<VerificationId> {
		this.started.push({
			campId: input.campId,
			buildId: input.buildId,
			cohortAware: input.cohortAware,
		});
		return `verif-${this.started.length}` as VerificationId;
	}
	async get(id: VerificationId) {
		if (this.pending) return undefined;
		const index = Number(id.slice("verif-".length)) - 1;
		const started = this.started[index];
		if (!started) return undefined;
		return create(VerificationResultRecordSchema, {
			verificationId: id,
			campId: started.campId,
			buildId: started.buildId,
			verdict: this.verdictByCamp.get(started.campId) ?? this.verdict,
			reasons: [],
		});
	}
	async tick() {
		return [];
	}
}

export class FakeRunbooks implements RunbookExecutor {
	readonly runs: { path: string; args: JsonObject }[] = [];
	failing = new Set<string>();
	async run(input: Readonly<{ path: string; args: JsonObject }>) {
		this.runs.push(input);
		if (this.failing.has(input.path))
			return {
				ok: false as const,
				reasons: [
					reason("runbook-step-failed", `${input.path} failed`, "fix it"),
				],
			};
		return { ok: true as const, value: { steps: 1 } };
	}
}

export class FakeActions implements ActionExecutor {
	readonly requests: ActionRequest[] = [];
	readonly supported = new Set<string>();
	respond: (
		request: ActionRequest,
	) => Outcome<ActionProgress> | Promise<Outcome<ActionProgress>> = () => ({
		ok: true,
		value: { status: "succeeded" },
	});
	async supports({ action }: ActionTarget) {
		return this.supported.has(action);
	}
	async execute(request: ActionRequest) {
		this.requests.push(request);
		return this.respond(request);
	}
}

export class FakeSuites implements VerifyPort {
	readonly runs: string[] = [];
	readonly queried: SuiteTarget[] = [];
	supported: (target: SuiteTarget) => boolean = () => true;
	async supports(target: SuiteTarget) {
		this.queried.push(target);
		return this.supported(target);
	}
	async run(input: Readonly<{ suite: string }>) {
		this.runs.push(input.suite);
		return { ok: true as const, value: {} };
	}
}

export class FakeNotify implements NotificationPort {
	readonly sent: { channel: string; subject: string; body: JsonObject }[] = [];
	async notify(
		input: Readonly<{ channel: string; subject: string; body: JsonObject }>,
	) {
		this.sent.push(input);
	}
}

export class FakeCampPolicy implements CampPolicy {
	readonly bindings = new Map<string, PolicyBindingRecord>();
	readonly previous = new Map<string, PolicyBindingRecord>();
	async binding(campId: CampId) {
		return this.bindings.get(campId);
	}
	async bind(
		input: Readonly<{
			campId: CampId;
			build: BuildRecord;
			mode: PolicyMode;
			promotionId: string;
		}>,
	) {
		const current =
			this.bindings.get(input.campId) ??
			create(PolicyBindingRecordSchema, { campId: input.campId });
		const digestOf = input.build.manifest?.declarationHash ?? "";
		const next = create(PolicyBindingRecordSchema, {
			...current,
			buildId: input.build.buildId,
			promotionId: input.promotionId,
			...(input.mode === PolicyMode.ENFORCE
				? { enforcedRailDigest: digestOf, candidateRailDigest: "" }
				: { candidateRailDigest: digestOf }),
		});
		this.previous.set(input.promotionId, current);
		this.bindings.set(input.campId, next);
		return { ok: true as const, value: next };
	}
	async restore(input: Readonly<{ campId: CampId; promotionId: string }>) {
		const before = this.previous.get(input.promotionId);
		const next = create(PolicyBindingRecordSchema, {
			campId: input.campId,
			enforcedRailDigest: before?.enforcedRailDigest ?? "",
			buildId: before?.buildId ?? "",
			promotionId: input.promotionId,
		});
		this.bindings.set(input.campId, next);
		return { ok: true as const, value: next };
	}
}

export const unfinished = async () => "in-progress" as const;
