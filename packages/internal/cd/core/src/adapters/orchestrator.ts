// Orchestrator realizer (D6, WP7). Resource-graph changes of a Set go through
// `runOrchestrator` (ResourceActors under ActorHost leases, choreographed
// compensation) behind a workload-attested apply. Rebuilt from the deleted
// `@hobo/cloud` CD plane without its defects:
//   - C3: nothing is fabricated. No simulated outputs, no injected health,
//     no fixture attestor: the attestor, executor and broker are injected, and
//     an unattestable worker blocks with a typed reason.
//   - C4: a rollback Set is an ordinary Set. The realizer diffs the desired
//     resources against what it realized (its fenced ledger) and re-applies
//     exactly the changed nodes, so the predecessor Set is re-applied.
// Only changed nodes reconcile: unchanged resources are skipped, removed ones
// are destroyed in reverse order (except those the reconciler asks to keep on
// departure), and the ledger records the realized state only after the
// orchestrator reports the deployment deployed.
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	CLOUD_EVENTS,
	destroyResource,
	type IacProvider,
	iacExecutionId,
	iacProgramFor,
	type OrchestratorDeps,
	type ResolvedDeploymentSet,
	type ResourcePlan,
	runOrchestrator,
} from "@hobo/control-plane";
import {
	type EventEnvelope,
	type EventStore,
	EventStoreError,
	type JsonObject,
	type PrincipalRef,
} from "@hobo/core";
import {
	type AttestationDocument,
	type LaunchMeasurement,
	verifyWorkloadAttestation,
} from "@hobo/identity-core";
import {
	type ReasonRecord,
	type ReconcileObservationRecord,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	type ResourceObservation,
	ResourceObservationSchema,
	SetOrigin,
} from "../_generated/cd_pb.js";
import type { CdContext, RealizeInput, Realizer } from "../ports.js";
import { keepOf } from "../reconcile/departure.js";
import { reason } from "../reconcile/errors.js";
import { stableJson } from "../reconcile/json.js";
import { readStreamHead, type StreamHeadSource } from "../stream-head.js";

export const ORCHESTRATOR_LEDGER = Object.freeze({
	stream: (campId: string) => `cd-realizer-graph-${campId}`,
	claimed: "cd.realizer.GraphClaimed",
	realized: "cd.realizer.GraphRealized",
} as const);

const RESOURCE_STARTS: ReadonlySet<string> = new Set([
	CLOUD_EVENTS.ResourceProvisioning,
	CLOUD_EVENTS.ResourceDestroying,
]);
const RECONCILED_STATE: ReadonlyMap<string, ResourceJournal["state"]> = new Map(
	[
		["applied", "provisioned"],
		["destroyed", "destroyed"],
	],
);
const CLAIM_ATTEMPTS = 5;

/** The host attestor shape `@hobo/identity` attestors implement. */
export type HostAttestor = Readonly<{
	createDocument(input: {
		launchMeasurement: LaunchMeasurement;
		claimed?: JsonObject;
	}): Promise<AttestationDocument>;
	publicKeys(): readonly Readonly<{
		hostId: string;
		keyId: string;
		verificationKey: string;
	}>[];
}>;

export type OrchestratorRealizerDeps = Pick<
	OrchestratorDeps,
	"actorHost" | "executor" | "broker"
> & {
	readonly store: EventStore & StreamHeadSource;
	readonly tenant: string;
	readonly attestor: HostAttestor;
	readonly hostId: string;
	readonly isolationTier?: string;
	readonly refresh?: Pick<IacProvider, "refresh">;
	readonly now: () => number;
	/** Lifetime of one apply attestation; default 5 minutes. */
	readonly attestationTtlMs?: number;
};

type LedgerEntry = Readonly<{
	hash: string;
	deploymentId: string;
	kind: string;
	plan: ResourcePlan;
	appliedDeps?: readonly string[];
}>;

type Claim = Readonly<{
	fence: string;
	setId: string;
	resources: Readonly<Record<string, LedgerEntry>>;
	journalSeq: number;
}>;

type ResourceJournal = Readonly<{
	state: "provisioned" | "destroyed" | "pending";
	seq: number;
	provisionedSeq: number;
}>;

type Ledger = Readonly<{
	setId: string;
	resources: Readonly<Record<string, LedgerEntry>>;
	order: readonly string[];
	seq: number;
	claim?: Claim;
	recovered?: ReadonlySet<string>;
}>;

const EMPTY_LEDGER: Ledger = Object.freeze({
	setId: "",
	resources: {},
	order: [],
	seq: 0,
});

export function resourceNodeHash(
	resolved: ResolvedDeploymentSet,
	resource: ResourcePlan,
): string {
	const match = resolved.matches.find((m) => m.resource === resource.name);
	const body = stableJson({
		name: resource.name,
		port: resource.port,
		provider: match?.providerId ?? resource.provider,
		deps: [...resource.deps].sort(),
		strategy: resource.strategy ?? "",
		region: resource.region ?? "",
		productId: resource.productId ?? "",
		realizationParameters: resource.realizationParameters ?? {},
	});
	return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

export function diffGraph(
	ledger: Pick<Ledger, "resources">,
	resolved: ResolvedDeploymentSet,
	keep: ReadonlySet<string> = new Set(),
): Readonly<{
	changed: readonly ResourcePlan[];
	unchanged: readonly string[];
	removed: readonly string[];
}> {
	const changed: ResourcePlan[] = [];
	const unchanged: string[] = [];
	const declared = new Set<string>();
	for (const resource of resolved.plan.resources) {
		declared.add(resource.name);
		const hash = resourceNodeHash(resolved, resource);
		if (ledger.resources[resource.name]?.hash === hash)
			unchanged.push(resource.name);
		else changed.push(resource);
	}
	const removed = Object.keys(ledger.resources)
		.filter((name) => !declared.has(name) && !keep.has(name))
		.sort();
	return Object.freeze({ changed, unchanged, removed });
}

function journaledState({
	type,
	data,
}: EventEnvelope): ResourceJournal["state"] | undefined {
	switch (type) {
		case CLOUD_EVENTS.ResourceProvisioning:
		case CLOUD_EVENTS.ResourceDestroying:
		case CLOUD_EVENTS.ResourceFailed:
			return "pending";
		case CLOUD_EVENTS.ResourceProvisioned:
			return "provisioned";
		case CLOUD_EVENTS.ResourceDestroyed:
			return "destroyed";
		case CLOUD_EVENTS.ResourceReconciled: {
			const { outcome, restoredState } = data as {
				outcome: string;
				restoredState?: string;
			};
			return (
				RECONCILED_STATE.get(outcome) ??
				(restoredState === "provisioned" || restoredState === "destroyed"
					? restoredState
					: "pending")
			);
		}
		default:
			return undefined;
	}
}

function plannedEntries(
	input: RealizeInput,
	changed: readonly ResourcePlan[],
	deploymentId: string,
): ReadonlyMap<string, LedgerEntry> {
	const names = new Set(changed.map(({ name }) => name));
	const entries = new Map<string, LedgerEntry>();
	for (const resource of changed)
		entries.set(resource.name, {
			hash: resourceNodeHash(input.resolved, resource),
			deploymentId,
			kind: resource.port,
			plan: structuredClone(resource),
			appliedDeps: resource.deps.filter((dep) => names.has(dep)),
		});
	return entries;
}

function dependentsFirst(
	names: readonly string[],
	resources: Ledger["resources"],
): readonly string[] {
	const left = [...names];
	const out: string[] = [];
	while (left.length > 0) {
		const free = left.findIndex(
			(name) =>
				!left.some(
					(other) =>
						other !== name && resources[other]?.plan.deps.includes(name),
				),
		);
		out.push(...left.splice(Math.max(free, 0), 1));
	}
	return out;
}

function blocked(
	input: RealizeInput,
	reasons: readonly ReasonRecord[],
	setId = "",
): ReconcileObservationRecord {
	return create(ReconcileObservationRecordSchema, {
		campId: input.campId,
		setId,
		reconcilerId: input.reconcilerId,
		fenceToken: input.fence.toString(10),
		status: ReconcileStatus.BLOCKED,
		reasons: [...reasons],
	});
}

export class RealizeExecFailed extends Error {
	readonly resourceId: string;
	readonly classification: string;
	constructor(resourceId: string, classification: string, why: string) {
		super(`${resourceId}: ${classification} exec failure: ${why}`);
		this.name = "RealizeExecFailed";
		this.resourceId = resourceId;
		this.classification = classification;
	}
}

function withExecutorRun(
	executor: OrchestratorDeps["executor"],
	run: OrchestratorDeps["executor"]["run"],
): OrchestratorDeps["executor"] {
	const wrapped =
		executor.driver === undefined ? { run } : { run, driver: executor.driver };
	return wrapped;
}

export function failFastExecutor(
	executor: OrchestratorDeps["executor"],
): OrchestratorDeps["executor"] {
	return withExecutorRun(executor, async (program, credential, options) => {
		const result = await executor.run(program, credential, options);
		if (result.status === "failed")
			throw new RealizeExecFailed(
				program.resourceId,
				result.classification,
				result.reason,
			);
		return result;
	});
}

export function createOrchestratorRealizer(
	d: OrchestratorRealizerDeps,
): Realizer {
	const ttl = d.attestationTtlMs ?? 300_000;
	const executor = failFastExecutor(d.executor);

	async function resourceJournals(
		deploymentId: string,
	): Promise<ReadonlyMap<string, ResourceJournal>> {
		const journals = new Map<string, ResourceJournal>();
		for await (const event of d.store.read(`deployment:${deploymentId}`)) {
			const state = journaledState(event);
			if (event.tenant !== d.tenant || !state) continue;
			const { seq } = event;
			const { resourceId } = event.data as { resourceId: string };
			journals.set(resourceId, {
				state,
				seq,
				provisionedSeq:
					state === "provisioned"
						? seq
						: (journals.get(resourceId)?.provisionedSeq ?? 0),
			});
		}
		return journals;
	}

	async function withClaims(
		ledger: Ledger,
		claims: readonly Claim[],
	): Promise<Ledger> {
		const deployments = new Map<string, ReturnType<typeof resourceJournals>>();
		const journalOf = async (entry: LedgerEntry, name: string) => {
			const journals =
				deployments.get(entry.deploymentId) ??
				resourceJournals(entry.deploymentId);
			deployments.set(entry.deploymentId, journals);
			return (await journals).get(name);
		};
		const resources = { ...ledger.resources };
		for (const claim of claims)
			for (const [name, entry] of Object.entries(claim.resources)) {
				const journal = await journalOf(entry, name);
				if (!journal || journal.seq <= claim.journalSeq) continue;
				const previous = resources[name];
				const latest =
					journal.provisionedSeq > claim.journalSeq ? entry : previous;
				if (latest) resources[name] = { ...latest, hash: "" };
			}
		for (const [name, entry] of Object.entries(resources)) {
			const journal = await journalOf(entry, name);
			if (journal?.state === "destroyed") delete resources[name];
			else if (journal?.state === "pending")
				resources[name] = { ...entry, hash: "" };
		}
		const claim = claims.at(-1);
		return {
			...ledger,
			resources,
			recovered: new Set(
				Object.keys(resources).filter((name) => !(name in ledger.resources)),
			),
			...(claim && { claim }),
		};
	}

	async function readLedger(campId: string): Promise<Ledger> {
		let out = EMPTY_LEDGER;
		let claims: Claim[] = [];
		for await (const event of d.store.read(
			ORCHESTRATOR_LEDGER.stream(campId),
		)) {
			if (event.type === ORCHESTRATOR_LEDGER.claimed) {
				claims.push(event.data as Claim);
				out = { ...out, seq: event.seq };
			}
			if (event.type !== ORCHESTRATOR_LEDGER.realized) continue;
			const data = event.data as {
				setId: string;
				resources: Record<string, LedgerEntry>;
				order: string[];
			};
			claims = [];
			out = {
				setId: data.setId,
				resources: data.resources,
				order: data.order,
				seq: event.seq,
			};
		}
		return claims.length > 0 ? withClaims(out, claims) : out;
	}

	async function claimLedger(
		input: RealizeInput,
		deploymentId: string,
		actor: PrincipalRef,
	): Promise<
		| Readonly<{ ledger: Ledger; planned: ReadonlyMap<string, LedgerEntry> }>
		| Readonly<{ code: "stale-fence" | "store-unavailable" }>
	> {
		const fence = input.fence.toString(10);
		const setId = input.desired.setId;
		const keep = keepOf(input);
		for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
			try {
				const ledger = await readLedger(input.campId);
				const diff = diffGraph(ledger, input.resolved, keep);
				const planned = plannedEntries(input, diff.changed, deploymentId);
				const { claim: open } = ledger;
				if (
					open
						? open.fence === fence &&
							open.setId === setId &&
							Object.keys(open.resources).sort().join() ===
								[...planned.keys()].sort().join()
						: diff.changed.length === 0 && diff.removed.length === 0
				)
					return { ledger, planned };
				let journalSeq = 0;
				for await (const event of d.store.read(`deployment:${deploymentId}`))
					journalSeq = event.seq;
				const claim: Claim = {
					fence,
					setId,
					resources: Object.fromEntries(planned),
					journalSeq,
				};
				await d.store.append(
					ORCHESTRATOR_LEDGER.stream(input.campId),
					[{ type: ORCHESTRATOR_LEDGER.claimed, data: claim }],
					{
						expectedSeq: ledger.seq,
						actor,
						tenant: d.tenant,
						fenceToken: input.fence,
					},
				);
			} catch (error) {
				const code = error instanceof EventStoreError ? error.code : "";
				if (code === "STALE_FENCE") return { code: "stale-fence" };
				if (code !== "OPTIMISTIC_SEQUENCE_CONFLICT") break;
			}
		}
		return { code: "store-unavailable" };
	}

	async function takenOver(campId: string, ledger: Ledger): Promise<boolean> {
		for await (const _ of d.store.read(
			ORCHESTRATOR_LEDGER.stream(campId),
			ledger.seq + 1,
		))
			return true;
		return false;
	}

	async function writeLedger(
		input: RealizeInput,
		previous: Ledger,
		resources: ReadonlyMap<string, LedgerEntry>,
		order: readonly string[],
		actor: PrincipalRef,
	): Promise<void> {
		await d.store.append(
			ORCHESTRATOR_LEDGER.stream(input.campId),
			[
				{
					type: ORCHESTRATOR_LEDGER.realized,
					data: {
						setId: input.desired.setId,
						resources: Object.fromEntries(resources),
						order: [...order],
					},
					meta: {
						idempotencyKey: `${input.campId}:${input.desired.setId}:${input.fence}`,
					},
				},
			],
			{
				expectedSeq: previous.seq,
				actor,
				tenant: d.tenant,
				fenceToken: input.fence,
			},
		);
	}

	async function attest(
		input: RealizeInput,
		nowMs: number,
	): Promise<ReasonRecord | undefined> {
		const runId = `${input.campId}:${input.desired.setId}:${input.fence}`;
		const launchMeasurement: LaunchMeasurement = {
			runId,
			tenant: d.tenant,
			parentPrincipal: {
				kind: "service",
				id: `cd-reconciler:${input.reconcilerId}`,
			},
			codeVersion: {
				digest: input.resolved.planHash,
				version: input.desired.setId,
			},
			componentImageDigest: input.resolved.contentHash,
			hostId: d.hostId,
			issuedAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttl).toISOString(),
			nonce: createHash("sha256").update(runId).digest("hex"),
			isolationTier: d.isolationTier ?? "in-process",
		};
		try {
			const document = await d.attestor.createDocument({
				launchMeasurement,
				claimed: {
					tenant: d.tenant,
					setId: input.desired.setId,
					campId: input.campId,
				},
			});
			const verdict = verifyWorkloadAttestation(document, {
				knownImageDigests: [input.resolved.contentHash],
				hostPublicKeys: d.attestor.publicKeys(),
				now: new Date(nowMs).toISOString(),
			});
			if (verdict.state === "attested") return undefined;
			return reason("attestation-refused", verdict.reason, input.campId);
		} catch {
			return reason(
				"attestation-refused",
				"The apply worker could not be attested.",
				input.campId,
			);
		}
	}

	async function observe(
		input: RealizeInput,
		_ctx: CdContext,
	): Promise<ReconcileObservationRecord> {
		const ledger = await readLedger(input.campId);
		const keep = keepOf(input);
		const diff = diffGraph(ledger, input.resolved, keep);
		const resources: ResourceObservation[] = [];
		let drifted = false;
		for (const name of Object.keys(ledger.resources).sort()) {
			const entry = ledger.resources[name];
			if (!entry) continue;
			let driftKind = "";
			if (d.refresh) {
				const plan = entry.plan;
				const report = await d.refresh.refresh(
					iacProgramFor(
						entry.deploymentId,
						plan,
						"preview",
						d.tenant,
						d.executor.driver,
					),
				);
				if (report.drift) {
					driftKind = "modified";
					drifted = true;
				}
			}
			resources.push(
				create(ResourceObservationSchema, {
					resource: name,
					physicalId: `${entry.deploymentId}/${name}`,
					outputsHash: entry.hash,
					healthy: driftKind === "",
					driftKind,
					kind: entry.kind,
				}),
			);
		}
		const converged =
			ledger.setId !== "" &&
			ledger.claim === undefined &&
			diff.changed.length === 0 &&
			diff.removed.length === 0;
		return create(ReconcileObservationRecordSchema, {
			campId: input.campId,
			setId: converged ? input.desired.setId : ledger.setId,
			reconcilerId: input.reconcilerId,
			fenceToken: input.fence.toString(10),
			status: !converged
				? ReconcileStatus.CONVERGING
				: drifted
					? ReconcileStatus.DRIFTED
					: ReconcileStatus.CONVERGED,
			resources,
		});
	}

	return Object.freeze({
		observe,
		async converge(
			input: RealizeInput,
			ctx: CdContext,
		): Promise<ReconcileObservationRecord> {
			if (
				input.resolved.contentHash !== input.desired.contentHash ||
				input.resolved.campId !== input.campId
			)
				return blocked(input, [
					reason(
						"resolved-set-mismatch",
						`resolved set ${input.resolved.contentHash} for ${input.resolved.campId} does not match Set ${input.desired.setId}`,
						input.desired.setId,
					),
				]);
			const head = await readStreamHead(
				d.store,
				ORCHESTRATOR_LEDGER.stream(input.campId),
			);
			if (head && head.ownerEpoch > input.fence)
				return blocked(input, [
					reason(
						"stale-fence",
						`ledger is fenced at ${head.ownerEpoch}, this pass holds ${input.fence}`,
						input.campId,
					),
				]);
			const refused = await attest(input, ctx.now());
			if (refused) return blocked(input, [refused]);
			const actor: PrincipalRef = {
				kind: "service",
				id: `cd-reconciler:${input.reconcilerId}`,
			};
			const deploymentId = `cd.${input.campId}.${input.desired.setId}`;
			const claimed = await claimLedger(input, deploymentId, actor);
			if ("code" in claimed)
				return blocked(input, [
					reason(
						claimed.code,
						"The change could not be claimed in the ledger.",
						input.campId,
					),
				]);
			const { ledger, planned } = claimed;
			const diff = diffGraph(ledger, input.resolved, keepOf(input));
			let stopped: ReasonRecord | undefined;
			const stopReason = async (): Promise<ReasonRecord | undefined> => {
				if (input.signal.aborted)
					return reason(
						"reconcile-cancelled",
						"The pass was cancelled before the change was complete.",
						input.campId,
					);
				try {
					if (!(await takenOver(input.campId, ledger))) return undefined;
				} catch {
					return reason(
						"store-unavailable",
						"The ledger could not be read before the next change.",
						input.campId,
					);
				}
				return reason(
					"stale-fence",
					"Another host took over before the change was complete.",
					input.campId,
				);
			};
			const loadStreamHead = d.store.loadStreamHead?.bind(d.store);
			const store: OrchestratorRealizerDeps["store"] = {
				async append(stream, events, options) {
					if (events.some(({ type }) => RESOURCE_STARTS.has(type))) {
						stopped = await stopReason();
						if (stopped) throw new Error(stopped.message);
					}
					return d.store.append(stream, events, options);
				},
				read: (stream, fromSeq) => d.store.read(stream, fromSeq),
				subscribe: (filter, handler) => d.store.subscribe(filter, handler),
				snapshot: (...args) => d.store.snapshot(...args),
				getStreamHead: (stream) => d.store.getStreamHead?.(stream),
				...(loadStreamHead && { loadStreamHead }),
			};
			const heldExecutor = withExecutorRun(
				executor,
				async (program, credential, options) => {
					stopped = await stopReason();
					if (!stopped) return executor.run(program, credential, options);
					const execId = iacExecutionId(program);
					return {
						status: "failed",
						execId,
						events: [],
						classification: "retryable",
						reason: stopped.message,
						sandbox: {
							execId,
							backend: "in-process",
							credentialId: credential.id,
							allowedEgress: [],
							ambientCredentials: false,
						},
					};
				},
			);
			const next = new Map<string, LedgerEntry>(
				Object.entries(ledger.resources),
			);
			try {
				if (diff.changed.length > 0) {
					const changedNames = new Set(diff.changed.map((r) => r.name));
					const fullResources = new Map(diff.changed.map((r) => [r.name, r]));
					const subset = diff.changed.map((r) => ({
						...r,
						deps: r.deps.filter((dep) => changedNames.has(dep)),
					}));
					const fullSpecExecutor = withExecutorRun(
						heldExecutor,
						(program, credential, options) => {
							const resource = fullResources.get(program.resourceId);
							return heldExecutor.run(
								resource
									? { ...program, resource: structuredClone(resource) }
									: program,
								credential,
								options,
							);
						},
					);
					const result = await runOrchestrator(
						{
							store,
							actorHost: d.actorHost,
							executor: fullSpecExecutor,
							broker: d.broker,
						},
						{
							...input.resolved.plan,
							resources: subset,
							dependencyOrder: input.resolved.plan.dependencyOrder.filter((n) =>
								changedNames.has(n),
							),
						},
						deploymentId,
						{ tenant: d.tenant, actor, correlationId: input.desired.setId },
					);
					if (stopped) return blocked(input, [stopped], ledger.setId);
					if (result.status !== "deployed")
						return blocked(
							input,
							[
								reason(
									result.status === "waiting"
										? "realize-failed"
										: "realize-blocked",
									`orchestrator ${result.status}${result.compensation ? ` (${result.compensation.status})` : ""}`,
									input.campId,
								),
							],
							ledger.setId,
						);
					for (const { name } of diff.changed) {
						const entry = planned.get(name);
						if (entry) next.set(name, entry);
					}
				}
				const order = ledger.order.length > 0 ? ledger.order : [];
				const removeOrder = dependentsFirst(
					diff.removed
						.filter(
							(name) =>
								input.desired.origin !== SetOrigin.DEPARTURE ||
								!ledger.recovered?.has(name),
						)
						.sort((a, b) => order.indexOf(b) - order.indexOf(a)),
					ledger.resources,
				);
				for (const name of removeOrder) {
					const entry = ledger.resources[name];
					if (!entry) continue;
					const plan = {
						...entry.plan,
						deps: [...(entry.appliedDeps ?? entry.plan.deps)],
					};
					const destroyed = await destroyResource(
						{
							store,
							actorHost: d.actorHost,
							executor,
							broker: d.broker,
						},
						plan,
						{ deploymentId: entry.deploymentId, tenant: d.tenant, actor },
					);
					if (stopped) return blocked(input, [stopped], ledger.setId);
					if (destroyed.kind === "failed")
						return blocked(
							input,
							[
								reason(
									"realize-failed",
									"The resource could not be destroyed.",
									name,
								),
							],
							ledger.setId,
						);
					next.delete(name);
				}
			} catch {
				if (stopped) return blocked(input, [stopped], ledger.setId);
				return blocked(
					input,
					[
						reason(
							"realize-failed",
							"The orchestrator could not complete the operation.",
							input.campId,
						),
					],
					ledger.setId,
				);
			}
			const order = [
				...input.resolved.plan.dependencyOrder,
				...[...next.keys()].filter(
					(n) => !input.resolved.plan.dependencyOrder.includes(n),
				),
			];
			await writeLedger(input, ledger, next, order, actor);
			return observe(input, ctx);
		},
	} satisfies Realizer);
}
