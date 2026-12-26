import { create } from "@bufbuild/protobuf";
import {
	canonicalManifestHash,
	type HoboManifest,
	parseManifest,
	serializeManifest,
} from "@hobo/bindles";
import type {
	BuildId,
	CampId,
	CampReconciler,
	CdContext,
	ContinuousDelivery,
	Digest,
	OtelMetricPoint,
	Outcome,
	PromotionId,
	ReconcilerId,
	TelemetrySink,
} from "@hobo/cd-core";
import {
	ArtifactKind,
	BUILD_MANIFEST_SCHEMA,
	type BuildManifestRecord,
	BuildManifestRecordSchema,
	BuildOrigin,
	type BuildRecord,
	type PromotionRecord,
	PromotionState,
	type ReasonRecord,
	type ReconcileObservationRecord,
	ReconcilerMode,
	ReconcileStatus,
	SetOrigin,
	type SetRecord,
} from "@hobo/cd-core";
import {
	ANONYMOUS_PRINCIPAL,
	admitRelease,
	CLOUD_EVENTS,
	captureReleaseVacancy,
	claimDeployment,
	collectStream,
	type DeploymentAccessScope,
	type DeploymentChangeSet,
	type DeploymentMode,
	type DeploymentPlan,
	type DeploymentQuotaAuthority,
	DeploymentQuotaDeniedError,
	type DeployResult,
	type DeployResultPlanned,
	deploy,
	deploymentViewProjection,
	foldDeploymentOwnership,
	type GatewayContext,
	type GatewayDeps,
	holdDeployment,
	holdsDeployment,
	lowerManifest,
	manifestHostingPolicy,
	mayAccessDeployment,
	type OrchestratorDeps,
	type OrchestratorResult,
	type ParsedRecoveryEvidence,
	type PlanBindingAuthority,
	type PlannerRegistry,
	type PlanRemediation,
	type PlanResult,
	plan as planDeployment,
	recordedTeardownPlan,
	recordRecoveryEvidence,
	releaseDeploymentQuota,
	releaseRefusals,
	releaseRejection,
	requiresRecoveryEvidence,
	runCompensation,
	runOrchestrator,
	type SharedHostingBudgetAuthority,
	samePrincipal,
	UnauthorizedCommandError,
} from "@hobo/control-plane";
import {
	type CatalogAuthority,
	CatalogError,
	type PlanningScope,
	suppliedBy,
} from "@hobo/control-plane/catalogs";
import {
	type EventEnvelope,
	isEventStoreOptimisticConflict,
	type PrincipalRef,
} from "@hobo/core";
import { hasHostingCustody } from "./hosting-custody.js";
import {
	type OutcomeRecovery,
	recoverUncertainOutcomes,
} from "./outcome-recovery.js";
import { sessionScope } from "./session.js";

export interface YardSession {
	readonly issuer?: string;
	readonly tenant: string;
	readonly principal: PrincipalRef;
	readonly token: string;
	readonly issuedAt: string;
}

export interface YardRuntime {
	readonly store: GatewayDeps["store"];
	readonly actorHost: GatewayDeps["actorHost"];
	readonly executor: OrchestratorDeps["executor"];
	readonly broker: OrchestratorDeps["broker"];
	readonly registry: PlannerRegistry;
	readonly catalogs?: CatalogAuthority;
	readonly deployment: YardDeployment;
	readonly outcomeRecovery?: OutcomeRecovery;
	readonly tenantQuota?: DeploymentQuotaAuthority;
	readonly hostingBudgetAuthority?: SharedHostingBudgetAuthority;
	readonly defaultHostingBudgetId?: string;
	readonly hostingBudgetRequired?: boolean;
	readonly hostingPlanBinding?: (request: {
		readonly deploymentId: string;
		readonly bindle: HoboManifest;
		readonly session: YardSession;
	}) => Promise<PlanBindingAuthority>;
	readonly hostingExecution?: {
		up(request: {
			admission: DeployResultPlanned;
			session: YardSession;
		}): Promise<UpResult>;
		down(request: {
			deploymentId: string;
			session: YardSession;
			bindle: HoboManifest;
		}): Promise<DownResult>;
	};
}

export interface YardPreflightRuntime {
	readonly registry: PlannerRegistry;
	readonly catalogs?: Pick<CatalogAuthority, "planning">;
	readonly hostingBudgetAuthority?: Pick<
		SharedHostingBudgetAuthority,
		"persistence" | "resolve"
	>;
	readonly defaultHostingBudgetId?: string;
	readonly hostingBudgetRequired?: boolean;
	readonly hostingPlanBinding?: YardRuntime["hostingPlanBinding"];
}

export interface DeployConfig {
	readonly objective?: string;
	readonly region?: string;
	readonly budgetId?: string;
	readonly mode?: DeploymentMode;
	readonly unavailableProviders?: readonly string[];
}

export interface PlanRenderedSuccess {
	readonly ok: true;
	readonly deploymentId: string;
	readonly planHash: string;
	readonly plan: DeploymentPlan;
	readonly resources: DeploymentPlan["resources"];
	readonly dependencyOrder: string[];
	readonly resourceProviderAccounts?: readonly {
		readonly resourceName: string;
		readonly providerAccountId: string;
	}[];
}

export interface PlanRenderedRejection {
	readonly ok: false;
	readonly deploymentId: string;
	readonly reason: string;
	readonly remediations: PlanRemediation[];
}

export type PlanRendered = PlanRenderedSuccess | PlanRenderedRejection;

export interface ProgressEvent {
	readonly type: string;
	readonly resourceId?: string;
	readonly detail: string;
	readonly reconciliation?: {
		readonly operation: "apply" | "destroy" | "unknown";
	};
}

export interface UpRejected {
	readonly status: "rejected";
	readonly deploymentId: string;
	readonly reason: string;
	readonly remediations: PlanRemediation[];
}

export interface UpRealized {
	readonly status: OrchestratorResult["status"];
	readonly deploymentId: string;
	readonly planHash: string;
	readonly plan: DeploymentPlan;
	readonly provisioned: string[];
	readonly progress: ProgressEvent[];
	readonly changes?: DeploymentChangeSet;
	readonly pruned?: string[];
	readonly pendingOperations?: OrchestratorResult["pendingOperations"];
	readonly transitionBlock?: OrchestratorResult["transitionBlock"];
}

export type UpResult = UpRejected | UpRealized;

export interface DownResult {
	readonly status: "destroyed" | "needs-human";
	readonly deploymentId: string;
	readonly destroyed: string[];

	readonly unverifiedResources?: readonly string[];
	readonly missingRecoveryEvidence?: readonly string[];
	readonly progress: ProgressEvent[];
}

export const BUILD_FILE = ".hobo/cd-build.json";
// public-contract: media type of the canonical Bindle bytes stored under declaration_hash.
export const DECLARATION_MEDIA_TYPE = "application/vnd.hobo.bindle+json";
// public-contract: artifact name of the stored declaration.
export const DECLARATION_ARTIFACT = "declaration";
export const ANONYMOUS_LABEL = "hobo.dev/anonymous";
// public-contract: bounded conductor passes before `up` reports "waiting".
export const DELIVERY_MAX_PASSES = 16;

// public-contract: typed delivery refusals; each carries a remediation.
export const DELIVERY_REFUSAL = Object.freeze({
	buildInvalid: "HOBO_BUILD_INVALID",
	buildStale: "HOBO_BUILD_STALE",
	artifactMissing: "HOBO_BUILD_ARTIFACT_MISSING",
	declarationMismatch: "HOBO_BUILD_DECLARATION_MISMATCH",
	buildRefused: "HOBO_BUILD_REFUSED",
	buildUnknown: "HOBO_BUILD_UNKNOWN",
	buildForeign: "HOBO_BUILD_FOREIGN",
	rollbackUnavailable: "HOBO_ROLLBACK_UNAVAILABLE",
	promotionRefused: "HOBO_PROMOTION_REFUSED",
	promotionHeld: "HOBO_PROMOTION_HELD",
	deliveryUnavailable: "HOBO_DELIVERY_UNAVAILABLE",
	teardownUnverified: "HOBO_TEARDOWN_UNVERIFIED",
	teardownEvidenceMissing: "HOBO_TEARDOWN_EVIDENCE_MISSING",
} as const);
export type DeliveryRefusalCode =
	(typeof DELIVERY_REFUSAL)[keyof typeof DELIVERY_REFUSAL];

// public-contract: metric names `hobo up`/`down` emit through the TelemetrySink.
export const DELIVERY_METRIC = Object.freeze({
	outcome: "hobo.cli.delivery.outcome",
	passes: "hobo.cli.delivery.passes",
	duration: "hobo.cli.delivery.duration",
} as const);

export interface BuildManifestCodec {
	write(manifest: BuildManifestRecord): Uint8Array;
	parse(bytes: Uint8Array): Outcome<BuildManifestRecord>;
}

export type DeliveryPorts = Pick<
	ContinuousDelivery,
	"build" | "artifacts" | "desired" | "promotions" | "createReconciler"
>;

export interface YardDelivery {
	readonly cd: DeliveryPorts;
	readonly buildManifest: BuildManifestCodec;
	readonly campFor?: (deploymentId: string) => string;
	readonly campConfig?: (campId: CampId) => Promise<DeployConfig | undefined>;
	readonly telemetry?: TelemetrySink;
	readonly now?: () => number;
	readonly maxPasses?: number;
}

export type YardDeployment =
	| { readonly kind: "cloud" }
	| ({ readonly kind: "cd" } & YardDelivery);

export type DeliveryMode = "up" | "to" | "rollback" | "anonymous" | "down";

export type DeliveryReceipt = Readonly<{
	campId: string;
	mode: DeliveryMode;
	buildId?: string | undefined;
	alias?: string | undefined;
	setId?: string | undefined;
	promotionId?: string | undefined;
	passes: number;
	refusal?: DeliveryRefusalCode | undefined;
	claimHint?: string | undefined;
}>;

export interface DeliverOptions {
	readonly deploymentId: string;
	readonly session: YardSession;
	readonly config?: DeployConfig | undefined;
	readonly buildManifest?: Uint8Array | undefined;
	readonly to?: string | undefined;
	readonly rollback?: boolean | undefined;
	readonly anonymous?: boolean | undefined;
	readonly onProgress?: ((event: ProgressEvent) => void) | undefined;
}

export type DeliveredResource = Readonly<{ name: string; holdsData: boolean }>;

export interface YardClient {
	readonly planAuthoritatively: (
		bindle: HoboManifest,
		options: {
			deploymentId: string;
			session: YardSession;
			config?: DeployConfig;
		},
	) => Promise<PlanRendered>;
	readonly plan: (
		bindle: HoboManifest,
		options: { deploymentId: string; config?: DeployConfig },
	) => PlanRendered;
	readonly preview: (
		bindle: HoboManifest,
		options: {
			deploymentId: string;
			session: YardSession;
			config?: DeployConfig;
		},
	) => Promise<PlanRendered>;
	readonly up: (
		bindle: HoboManifest,
		options: {
			deploymentId: string;
			session: YardSession;
			config?: DeployConfig;
		},
	) => Promise<UpResult>;
	readonly down: (
		bindle: HoboManifest,
		options: {
			deploymentId: string;
			session: YardSession;
			recoveryEvidence?: readonly ParsedRecoveryEvidence[];
		},
	) => Promise<DownResult>;
	readonly deliver: (
		bindle: HoboManifest,
		options: DeliverOptions,
	) => Promise<Readonly<{ result: UpResult; receipt?: DeliveryReceipt }>>;
	readonly teardown: (
		bindle: HoboManifest,
		options: Readonly<{
			deploymentId: string;
			session: YardSession;
			recoveryEvidence?: readonly ParsedRecoveryEvidence[];
			onProgress?: (event: ProgressEvent) => void;
		}>,
	) => Promise<Readonly<{ result: DownResult; receipt?: DeliveryReceipt }>>;
	readonly deliveredResources: (
		options: Readonly<{ deploymentId: string; session: YardSession }>,
	) => Promise<readonly DeliveredResource[]>;
	readonly teardownRecorded: (
		options: Parameters<YardClient["teardown"]>[1],
	) => ReturnType<YardClient["teardown"]>;
}

type GatewayDeployConfig = NonNullable<Parameters<typeof deploy>[1]["config"]>;

function progressFrom(events: OrchestratorResult["events"]): ProgressEvent[] {
	const progress: ProgressEvent[] = [];
	for (const event of events) {
		if (
			!event.type.startsWith("exec.") &&
			!event.type.startsWith("resource.")
		) {
			continue;
		}
		// SAFETY: `const data = event.data as {` is required at this I/O or test boundary.
		const data = event.data as {
			resourceId?: string;
			summary?: string;
			reason?: string;
			requiresReconciliation?: boolean;
			reconciliationOperation?: string;
		};
		const resourceId = data.resourceId;
		const reconciliation: ProgressEvent["reconciliation"] =
			data.requiresReconciliation === true
				? {
						operation:
							data.reconciliationOperation === "apply" ||
							data.reconciliationOperation === "destroy"
								? data.reconciliationOperation
								: ("unknown" as const),
					}
				: undefined;
		const detail = reconciliation
			? `The ${reconciliation.operation} outcome is unknown or unverified. Reconcile the provider before retrying.${data.reason ? ` ${data.reason}` : ""}`
			: (data.summary ?? data.reason ?? event.type);
		progress.push(
			resourceId !== undefined
				? {
						type: event.type,
						resourceId,
						detail,
						...(reconciliation && { reconciliation }),
					}
				: {
						type: event.type,
						detail,
						...(reconciliation && { reconciliation }),
					},
		);
	}
	return progress;
}

interface PlanConfigInput {
	deploymentId: string;
	objective?: string;
	region?: string;
}

function planConfig(
	deploymentId: string,
	config?: DeployConfig,
): PlanConfigInput {
	return {
		deploymentId,
		...(config?.objective !== undefined
			? { objective: config.objective }
			: undefined),
		...(config?.region !== undefined ? { region: config.region } : undefined),
	};
}

async function planningRegistry(
	{ registry, catalogs }: YardPreflightRuntime,
	deploymentId: string,
	session: YardSession,
	running?: PlanningScope["running"],
): Promise<PlannerRegistry> {
	return (
		(await catalogs?.planning(registry, {
			...sessionScope(session),
			deploymentId,
			...(running && { running }),
		})) ?? registry
	);
}

// public-contract: plans with the same financial and binding authorities used for admission, without exposing the gateway, event store, broker, or provider effects.
export async function planHostingAuthoritatively(
	runtime: YardPreflightRuntime,
	bindle: HoboManifest,
	{
		deploymentId,
		session,
		config,
	}: {
		readonly deploymentId: string;
		readonly session: YardSession;
		readonly config?: DeployConfig;
	},
): Promise<PlanRendered> {
	const budgetId = config?.budgetId ?? runtime.defaultHostingBudgetId;
	const authority = runtime.hostingBudgetAuthority;
	if (
		!budgetId ||
		!authority?.resolve ||
		authority.persistence !== "durable-cas"
	)
		return {
			ok: false,
			deploymentId,
			reason: "authoritative hosting budget is not configured",
			remediations: [],
		};
	if (!(runtime.hostingPlanBinding instanceof Function))
		return {
			ok: false,
			deploymentId,
			reason: "trusted Yard binding is not configured",
			remediations: [],
		};
	const binding = await runtime.hostingPlanBinding({
		deploymentId,
		bindle,
		session,
	});
	if (!binding)
		return {
			ok: false,
			deploymentId,
			reason: "trusted Yard binding is not configured",
			remediations: [],
		};
	const evidence = await authority.resolve({
		budgetId,
		tenantId: session.tenant,
		bindle,
		objective:
			config?.objective ??
			manifestHostingPolicy(bindle).budgetPolicy?.objective ??
			"min-cost",
	});
	if (
		evidence.budget.tenantId !== session.tenant ||
		evidence.budget.budgetId !== budgetId
	)
		throw new Error("hosting evidence belongs to another tenant or budget");
	const result = planDeployment(
		bindle,
		{
			...planConfig(deploymentId, config),
			hostingBudget: evidence,
			binding,
		},
		await planningRegistry(runtime, deploymentId, session),
	);
	return result.ok
		? {
				ok: true,
				deploymentId,
				planHash: result.planHash,
				plan: result.plan,
				resources: result.plan.resources,
				dependencyOrder: result.plan.dependencyOrder,
				...(result.hostingCommitment
					? {
							resourceProviderAccounts:
								result.hostingCommitment.allocations.map((allocation) => ({
									resourceName: allocation.resourceName,
									providerAccountId: allocation.providerAccountId,
								})),
						}
					: undefined),
			}
		: {
				ok: false,
				deploymentId,
				reason: result.reason,
				remediations: result.remediations,
			};
}

function rendered(result: PlanResult, deploymentId: string): PlanRendered {
	return result.ok
		? {
				ok: true,
				deploymentId,
				planHash: result.planHash,
				plan: result.plan,
				resources: result.plan.resources,
				dependencyOrder: result.plan.dependencyOrder,
			}
		: {
				ok: false,
				deploymentId,
				reason: result.reason,
				remediations: result.remediations,
			};
}

export function createYardClient(runtime: YardRuntime): YardClient {
	const gatewayDeps: GatewayDeps = {
		store: runtime.store,
		actorHost: runtime.actorHost,
		registry: runtime.registry,
	};
	if (runtime.catalogs) gatewayDeps.catalogs = runtime.catalogs;
	if (runtime.hostingBudgetAuthority)
		gatewayDeps.hostingBudgetAuthority = runtime.hostingBudgetAuthority;
	const orchestratorDeps: OrchestratorDeps = {
		store: runtime.store,
		actorHost: runtime.actorHost,
		executor: runtime.executor,
		broker: runtime.broker,
	};
	const { tenantQuota } = runtime;
	if (tenantQuota) orchestratorDeps.tenantQuota = tenantQuota;

	async function assessRelease(
		bindle: HoboManifest,
		{ deploymentId, session }: Pick<DeliverOptions, "deploymentId" | "session">,
		config: DeployConfig | undefined,
		running?: PlanningScope["running"],
	): Promise<ReleaseAssessment> {
		const planned = planDeployment(
			bindle,
			planConfig(deploymentId, config),
			await planningRegistry(runtime, deploymentId, session, running),
		);
		if (planned.ok)
			return {
				providers: planned.decisions.map(({ providerId }) => providerId),
				disallowed: [],
			};
		return {
			providers: [],
			disallowed: planned.remediations.filter(
				({ code }) => code === "catalog.entry-not-allowed",
			),
		};
	}

	const deployment = runtime.deployment;
	if (deployment?.kind !== "cloud" && deployment?.kind !== "cd")
		throw new TypeError("Choose a Yard deployment authority: cloud or cd.");
	if (deployment.kind === "cd" && (!deployment.cd || !deployment.buildManifest))
		throw new TypeError(
			"CD deployment requires a CD facade and a build manifest codec.",
		);
	const driver =
		deployment.kind === "cd"
			? createDesiredStateDriver(deployment, runtime.store)
			: undefined;

	async function captureTeardownRelease({
		deploymentId,
		session,
	}: Parameters<YardClient["teardown"]>[1]) {
		const vacate = await captureReleaseVacancy(runtime.store, {
			deploymentId,
			tenant: session.tenant,
		});
		return async (torn: Awaited<ReturnType<YardClient["teardown"]>>) => {
			const { receipt } = torn;
			if (torn.result.status === "destroyed")
				await vacate(
					driver && receipt
						? () => driver.canVacate(deploymentId, receipt.setId)
						: undefined,
				);
			return torn;
		};
	}

	async function teardownRegistry(
		{ deploymentId, session }: Parameters<YardClient["teardown"]>[1],
		history: readonly EventEnvelope[],
	): Promise<{ registry: PlannerRegistry } | { result: DownResult }> {
		if (!runtime.catalogs) return { registry: runtime.registry };
		try {
			const registry = await runtime.catalogs.teardown(runtime.registry, {
				...sessionScope(session),
				deploymentId,
				history,
			});
			return { registry };
		} catch (error) {
			if (!(error instanceof CatalogError) || error.code !== "entry-changed")
				throw error;
			return {
				result: {
					status: "needs-human",
					deploymentId,
					destroyed: [],
					unverifiedResources: activeResourceIds(
						history,
						deploymentId,
						session.tenant,
					),
					progress: [
						{ type: "resource.ProviderUncertain", detail: error.message },
					],
				},
			};
		}
	}

	async function destroyPlanned(
		deploymentPlan: DeploymentPlan,
		options: Parameters<YardClient["teardown"]>[1],
		held: readonly ProgressEvent[],
		expectedSeq?: number,
	): ReturnType<YardClient["teardown"]> {
		const { deploymentId, session } = options;
		const first = deploymentPlan.resources[0];
		const compensation = await runCompensation(
			orchestratorDeps,
			deploymentPlan,
			deploymentId,
			{
				resourceId: first?.name ?? deploymentId,
				reason: "operator-requested teardown",
			},
			{
				...sessionScope(session),
				correlationId: `down:${deploymentId}`,
				recoveryEvidence: options.recoveryEvidence ?? [],
				...(expectedSeq !== undefined && { expectedSeq }),
			},
		);
		if (tenantQuota && compensation.status === "rolled-back")
			await releaseDeploymentQuota(
				{ store: runtime.store, tenantQuota },
				{ tenant: session.tenant, deploymentId },
			);
		const events = await collectStream(
			runtime.store,
			`deployment:${deploymentId}`,
		);
		const { missingRecoveryEvidence } = compensation;
		const unverifiedResources =
			compensation.status === "rolled-back" ||
			missingRecoveryEvidence !== undefined
				? []
				: [
						...new Set([
							...activeResourceIds(events, deploymentId, session.tenant),
							...(compensation.pendingOperations ?? []).map(
								({ resourceId }) => resourceId,
							),
						]),
					].sort();
		return {
			result: {
				status:
					compensation.status === "rolled-back" ? "destroyed" : "needs-human",
				deploymentId,
				destroyed: compensation.destroyedOrder,
				...(unverifiedResources.length > 0 && { unverifiedResources }),
				...(missingRecoveryEvidence !== undefined && {
					missingRecoveryEvidence,
				}),
				progress: [...progressFrom(events), ...held],
			},
		};
	}

	async function readHeld({
		deploymentId,
		session,
	}: Readonly<{ deploymentId: string; session: YardSession }>) {
		const history = await collectStream(
			runtime.store,
			`deployment:${deploymentId}`,
		);
		if (
			history.some((event) => event.tenant !== session.tenant) ||
			isHidden(history, sessionScope(session))
		)
			throw new UnauthorizedCommandError(OTHER_PRINCIPAL);
		return history;
	}

	const client: YardClient = {
		planAuthoritatively(bindle, request) {
			return planHostingAuthoritatively(runtime, bindle, request);
		},
		plan(bindle, { deploymentId, config }) {
			return rendered(
				planDeployment(
					bindle,
					planConfig(deploymentId, config),
					runtime.registry,
				),
				deploymentId,
			);
		},
		async preview(bindle, { deploymentId, session, config }) {
			const history = await collectStream(
				runtime.store,
				`deployment:${deploymentId}`,
			);
			const registry = isHidden(history, sessionScope(session))
				? runtime.registry
				: await planningRegistry(
						runtime,
						deploymentId,
						session,
						await driver?.running(deploymentId),
					);
			return rendered(
				planDeployment(bindle, planConfig(deploymentId, config), registry),
				deploymentId,
			);
		},

		async up(bindle, options) {
			return (await client.deliver(bindle, options)).result;
		},

		async deliver(bindle, options) {
			const { deploymentId, session, config } = options;
			const budgetId = config?.budgetId ?? runtime.defaultHostingBudgetId;
			const history = await collectStream(
				runtime.store,
				`deployment:${deploymentId}`,
			);
			const scope = sessionScope(session);
			const standing = deliveryStanding(history, scope);
			if (standing === "denied" && isHidden(history, scope))
				throw new UnauthorizedCommandError(OTHER_PRINCIPAL);
			const requiresHosting =
				hasHostingCustody(history) ||
				runtime.hostingBudgetRequired === true ||
				budgetId !== undefined ||
				manifestHostingPolicy(bindle).required;
			if (requiresHosting && config?.mode !== undefined)
				return {
					result: {
						status: "rejected",
						deploymentId,
						reason: "budgeted hosting does not support deployment modes",
						remediations: [],
					},
				};
			if (requiresHosting && (!runtime.hostingExecution || !budgetId)) {
				let disallowed: ReleaseAssessment["disallowed"] = [];
				const refusals = await releaseRefusals(runtime.store, {
					bindle,
					deploymentId,
					tenant: scope.tenant,
					history,
					nowMs: Date.now(),
					providers: async () => {
						const assessed = await assessRelease(bindle, options, config);
						disallowed = assessed.disallowed;
						return assessed.providers;
					},
				});
				if (refusals.length > 0)
					return { result: releaseRefused(deploymentId, refusals, disallowed) };
				return {
					result: {
						status: "rejected",
						deploymentId,
						reason:
							"budgeted hosting requires a configured production supervisor and budget ID",
						remediations: [
							remediationOf(
								deploymentId,
								"budget.authority-required",
								"Reconnect this deployment's hosting supervisor and retry with its original budget ID.",
							),
						],
					},
				};
			}
			if (!requiresHosting && driver) {
				if (standing === "denied")
					throw new UnauthorizedCommandError(OTHER_PRINCIPAL);
				return driver.up(bindle, options, {
					take: () => takeDelivery(runtime.store, deploymentId, scope),
					async release(declared, serving, planning) {
						let disallowed: ReleaseAssessment["disallowed"] = [];
						const admission = await admitRelease(runtime.store, {
							bindle: declared,
							deploymentId,
							tenant: scope.tenant,
							history,
							serving,
							nowMs: Date.now(),
							providers: async () => {
								const assessed = await assessRelease(
									declared,
									options,
									planning,
									await driver.running(deploymentId),
								);
								disallowed = assessed.disallowed;
								return assessed.providers;
							},
						});
						return {
							withdraw: admission.withdraw,
							...(admission.refusals.length > 0 && {
								refused: releaseRefused(
									deploymentId,
									admission.refusals,
									disallowed,
								),
							}),
						};
					},
				});
			}
			if (options.to !== undefined || options.rollback) {
				const refused = refusal(
					DELIVERY_REFUSAL.deliveryUnavailable,
					`--to and --rollback select desired state, which this ${requiresHosting ? "budgeted hosting" : "Yard"} lane does not record`,
					requiresHosting
						? "Deploy the revision you want with `hobo up` (budgeted hosting has no revision selector)."
						: "Use a Yard configured for CD fulfillment, or deploy the revision you want with `hobo up`.",
				);
				return {
					result: refusedResult(deploymentId, refused),
					receipt: {
						campId: deploymentId,
						mode: options.rollback ? "rollback" : "to",
						passes: 0,
						refusal: refused.code,
					},
				};
			}
			const context: GatewayContext = {
				...scope,
				correlationId: `deploy:${deploymentId}`,
			};
			const { unavailableProviders: initiallyDown, ...baseConfig } =
				config ?? {};
			const unavailable = new Set<string>(initiallyDown ?? []);
			const effectiveConfig: GatewayDeployConfig = { ...baseConfig };
			if (unavailable.size > 0)
				effectiveConfig.unavailableProviders = [...unavailable].sort();
			if (budgetId) effectiveConfig.budgetId = budgetId;
			let withdraw: (() => Promise<void>) | undefined;
			const deployResult: DeployResult | UpRejected = await deploy(
				requiresHosting || !tenantQuota
					? gatewayDeps
					: {
							...gatewayDeps,
							tenantQuota,
							onReleaseAdmission(action) {
								withdraw = action;
							},
						},
				{ deploymentId, bindle, config: effectiveConfig },
				context,
			).catch((error: Error) => quotaRefusal(deploymentId, error));
			if (deployResult.status === "rejected") {
				return {
					result: {
						status: "rejected",
						deploymentId,
						reason: deployResult.reason,
						remediations: deployResult.remediations,
					},
				};
			}
			if (requiresHosting) {
				if (!deployResult.hostingReservationId || !runtime.hostingExecution)
					throw new Error(
						"budgeted plan has no authoritative reservation or supervisor",
					);
				return {
					result: await runtime.hostingExecution.up({
						admission: deployResult,
						session,
					}),
				};
			}

			const orchestrated = await runOrchestrator(
				orchestratorDeps,
				deployResult.plan,
				deploymentId,
				{
					...scope,
					correlationId: `deploy:${deploymentId}`,
					...(config?.mode !== undefined ? { mode: config.mode } : undefined),
				},
			).catch((error: Error) => quotaRefusal(deploymentId, error));
			if (orchestrated.status === "rejected") {
				if (activeResourceIds(history, deploymentId, scope.tenant).length === 0)
					await withdraw?.();
				return { result: orchestrated };
			}
			if (tenantQuota && orchestrated.status === "rolled-back")
				await releaseDeploymentQuota(
					{ store: runtime.store, tenantQuota },
					{ tenant: scope.tenant, deploymentId },
				);
			const blocked = (orchestrated.blockedProviderMoves ?? []).map((move) => ({
				type: "provider.move-blocked",
				resourceId: move.resource,
				detail: `Cannot move from ${move.from ?? "an unknown provider"} to ${move.to} until the existing resource and any uncertain effects are reconciled.`,
			}));
			return {
				result: {
					status: orchestrated.status,
					deploymentId,
					planHash: deployResult.planHash,
					plan: deployResult.plan,
					provisioned: orchestrated.provisioned,
					progress: [...progressFrom(orchestrated.events), ...blocked],
					changes: orchestrated.changes,
					pruned: orchestrated.pruned,
					...(orchestrated.pendingOperations !== undefined && {
						pendingOperations: orchestrated.pendingOperations,
					}),
					...(orchestrated.transitionBlock !== undefined && {
						transitionBlock: orchestrated.transitionBlock,
					}),
				},
			};
		},

		async down(bindle, options) {
			return (await client.teardown(bindle, options)).result;
		},

		async teardown(bindle, options) {
			const { deploymentId, session } = options;
			const history = await collectStream(
				runtime.store,
				`deployment:${deploymentId}`,
			);
			const scope = sessionScope(session);
			const hidden = isHidden(history, scope);
			if (
				(!hidden && hasHostingCustody(history)) ||
				runtime.hostingBudgetRequired ||
				manifestHostingPolicy(bindle).required
			) {
				if (hidden || !runtime.hostingExecution)
					return {
						result: {
							status: "needs-human",
							deploymentId,
							destroyed: [],
							progress: [],
						},
					};
				const finish = await captureTeardownRelease(options);
				return finish({
					result: await runtime.hostingExecution.down({
						deploymentId,
						session,
						bindle,
					}),
				});
			}
			if (hidden)
				return {
					result: {
						status: "destroyed",
						deploymentId,
						destroyed: [],
						progress: [],
					},
					...(deployment.kind === "cd" && {
						receipt: {
							campId: campIdOf(
								deployment.campFor?.(deploymentId) ?? deploymentId,
							),
							mode: "down",
							passes: 0,
						},
					}),
				};
			const finish = await captureTeardownRelease(options);
			if (driver)
				return finish(
					await driver.down(
						options,
						activeResourceIds(history, deploymentId, session.tenant),
					),
				);
			const removal = await teardownRegistry(options, history);
			if ("result" in removal) return removal;
			const planResult = planDeployment(
				bindle,
				planConfig(deploymentId),
				removal.registry,
			);
			if (planResult.ok)
				return finish(
					await destroyPlanned(
						planResult.plan,
						options,
						await recoverUncertainOutcomes(runtime, deploymentId, session),
					),
				);
			return {
				result: {
					status: "needs-human",
					deploymentId,
					destroyed: [],
					progress: [],
				},
			};
		},

		async deliveredResources(options) {
			await readHeld(options);
			return driver ? driver.resources(options.deploymentId) : [];
		},

		async teardownRecorded(options) {
			const { deploymentId, session } = options;
			const history = await readHeld(options);
			const blocked = (detail: string) => ({
				result: {
					status: "needs-human" as const,
					deploymentId,
					destroyed: [],
					progress: [{ type: "deployment.TeardownBlocked", detail }],
				},
			});
			const needsBindle = () =>
				blocked(
					"Budgeted hosting needs the project's Bindle to quote its cleanup. Run `hobo down` in the project.",
				);
			if (hasHostingCustody(history) || runtime.hostingBudgetRequired)
				return needsBindle();
			const finish = await captureTeardownRelease(options);
			if (driver)
				return finish(
					await driver.down(
						options,
						activeResourceIds(history, deploymentId, session.tenant),
					),
				);
			const confirmed = new Set<string>();
			const unchanged = (events: readonly EventEnvelope[]) =>
				events.length === history.length + confirmed.size &&
				history.every(({ id }, index) => events[index]?.id === id) &&
				events
					.slice(history.length)
					.every(
						({ id, type }) =>
							type === CLOUD_EVENTS.ResourceReconciled && confirmed.has(id),
					);
			const held = await recoverUncertainOutcomes(
				runtime,
				deploymentId,
				session,
				{
					history,
					confirmed,
					current: async () => unchanged(await readHeld(options)),
				},
			);
			const current = await readHeld(options);
			if (hasHostingCustody(current) || runtime.hostingBudgetRequired)
				return needsBindle();
			if (!unchanged(current))
				return blocked(
					"The deployment changed during recovery. Review its current resources and retry.",
				);
			const recorded = recordedTeardownPlan(current);
			if (recorded === undefined)
				return blocked(
					"The record cannot say how to destroy everything that remains, because an earlier change is unfinished or a resource was imported. Run `hobo down` in the project, then retry.",
				);
			if (runtime.catalogs) {
				const removal = await teardownRegistry(options, current);
				if ("result" in removal) return removal;
			}
			return finish(
				await destroyPlanned(recorded, options, held, current.at(-1)?.seq ?? 0),
			);
		},
	};
	return client;
}

type DriverUp = Readonly<{ result: UpResult; receipt: DeliveryReceipt }>;
type DriverDown = Readonly<{ result: DownResult; receipt: DeliveryReceipt }>;

interface DeliveryAdmission {
	take(): Promise<void>;
	release(
		declared: HoboManifest,
		serving: boolean,
		planning: DeployConfig | undefined,
	): Promise<
		Readonly<{
			refused?: UpRejected;
			withdraw: Awaited<ReturnType<typeof admitRelease>>["withdraw"];
		}>
	>;
}

interface ReleaseAssessment {
	readonly providers: readonly string[];
	readonly disallowed: UpRejected["remediations"];
}

function releaseRefused(
	deploymentId: string,
	refusals: Parameters<typeof releaseRejection>[1],
	disallowed: ReleaseAssessment["disallowed"],
): UpRejected {
	const { reason, remediations } = releaseRejection(deploymentId, refusals);
	return {
		status: "rejected",
		deploymentId,
		reason,
		remediations: [...disallowed, ...remediations],
	};
}

interface DesiredStateDriver {
	running(deploymentId: string): Promise<PlanningScope["running"]>;
	up(
		bindle: HoboManifest,
		options: DeliverOptions,
		admission: DeliveryAdmission,
	): Promise<DriverUp>;
	down(
		options: Readonly<{
			deploymentId: string;
			session: YardSession;
			recoveryEvidence?: readonly ParsedRecoveryEvidence[];
			onProgress?: (event: ProgressEvent) => void;
		}>,
		activeResources: readonly string[],
	): Promise<DriverDown>;
	canVacate(deploymentId: string, setId: string | undefined): Promise<boolean>;
	resources(deploymentId: string): Promise<DeliveredResource[]>;
}

type Refused = Readonly<{
	refused: true;
	code: DeliveryRefusalCode;
	message: string;
	reasons: readonly ReasonRecord[];
	remediation: string;
}>;

type Converged = Readonly<{
	passes: number;
	set?: SetRecord | undefined;
	observation?: ReconcileObservationRecord | undefined;
	promotion?: PromotionRecord | undefined;
	held?: PromotionRecord;
	failed?: PromotionRecord;
}>;

const FAILED_PROMOTION: ReadonlySet<PromotionState> = new Set([
	PromotionState.REJECTED,
	PromotionState.FAILED,
	PromotionState.SUPERSEDED,
]);
const WAITING_PROMOTION: ReadonlySet<PromotionState> = new Set([
	PromotionState.QUEUED,
	PromotionState.RESOLVING,
	PromotionState.AWAITING_APPROVAL,
	PromotionState.AWAITING_WINDOW,
	PromotionState.APPLYING,
]);
const HELD_PROMOTION: ReadonlySet<PromotionState> = new Set([
	PromotionState.AWAITING_APPROVAL,
	PromotionState.AWAITING_WINDOW,
]);

const STATUS_EVENT = {
	[ReconcileStatus.UNSPECIFIED]: "deployment.StatusObserved",
	[ReconcileStatus.CONVERGING]: "deployment.ReconcileStarted",
	[ReconcileStatus.CONVERGED]: "deployment.Converged",
	[ReconcileStatus.BLOCKED]: "deployment.ReconcileBlocked",
	[ReconcileStatus.DRIFTED]: "deployment.StatusObserved",
	[ReconcileStatus.OBSERVED]: "deployment.StatusObserved",
} as const satisfies Readonly<Record<ReconcileStatus, string>>;

const ANONYMOUS_CLAIM_HINT =
	"Claim this deployment: `hobo login` then `hobo up` (local Yard), or `hobo claim <account> --broker <uri> --token-file -` with the claim token on standard input (remote).";

function remediationOf(
	resource: string,
	code: string,
	remediation: string,
): PlanRemediation {
	return {
		resource,
		code,
		requiredPort: "",
		requiredFeatures: [],
		missing: [],
		remediation,
	};
}

function quotaRefusal(deploymentId: string, error: Error): UpRejected {
	if (!(error instanceof DeploymentQuotaDeniedError)) throw error;
	return {
		status: "rejected",
		deploymentId,
		reason: error.message,
		remediations: [
			remediationOf(
				deploymentId,
				`quota.${error.reason}`,
				"Take down a deployment you no longer need, or ask the operator to change this tenant's deployment limit, then retry.",
			),
		],
	};
}

function refusedResult(deploymentId: string, refused: Refused): UpRejected {
	return {
		status: "rejected",
		deploymentId,
		reason: `${refused.code}: ${refused.message}`,
		remediations: [
			remediationOf(deploymentId, refused.code, refused.remediation),
			...refused.reasons.map((item) =>
				remediationOf(
					item.subject === "" ? deploymentId : item.subject,
					item.code,
					item.remediation,
				),
			),
		],
	};
}

function isHidden(
	history: readonly EventEnvelope[],
	{ tenant, actor, identity }: DeploymentAccessScope,
): boolean {
	const own = history.filter((event) => event.tenant === tenant);
	return (
		(own.length === 0 && history.length > 0) ||
		!mayAccessDeployment(foldDeploymentOwnership(own), actor, identity)
	);
}

const OTHER_PRINCIPAL = "deployment belongs to a different principal";
const TAKE_ATTEMPTS = 3;

function deliveryStanding(
	history: readonly EventEnvelope[],
	{ tenant, actor, identity }: DeploymentAccessScope,
): "hold" | "claim" | "denied" {
	if (history.some((event) => event.tenant !== tenant)) return "denied";
	const ownership = foldDeploymentOwnership(history);
	if (holdsDeployment(ownership, actor, identity)) return "hold";
	const { holder, owner, pendingClaimBy } = ownership;
	return samePrincipal(holder, ANONYMOUS_PRINCIPAL) &&
		actor.delegatedBy === undefined &&
		(pendingClaimBy === undefined || samePrincipal(owner, actor))
		? "claim"
		: "denied";
}

async function takeDelivery(
	store: YardRuntime["store"],
	deploymentId: string,
	scope: DeploymentAccessScope,
	attempts = TAKE_ATTEMPTS,
): Promise<void> {
	const history = await collectStream(store, `deployment:${deploymentId}`);
	const standing = deliveryStanding(history, scope);
	try {
		if (
			standing === "hold" &&
			(await holdDeployment(store, deploymentId, scope)) === "held"
		)
			return;
		if (
			standing === "claim" &&
			(
				await claimDeployment(
					store,
					{ deploymentId, account: scope.actor.id },
					scope,
				)
			).status === "accepted"
		)
			return;
	} catch (error) {
		if (
			!(error instanceof Error && isEventStoreOptimisticConflict(error)) ||
			attempts <= 1
		)
			throw error;
		return takeDelivery(store, deploymentId, scope, attempts - 1);
	}
	throw new UnauthorizedCommandError(OTHER_PRINCIPAL);
}

function refusal(
	code: DeliveryRefusalCode,
	message: string,
	remediation: string,
	reasons: readonly ReasonRecord[] = [],
): Refused {
	return { refused: true, code, message, remediation, reasons };
}

function resourceNames(
	observation: ReconcileObservationRecord | undefined,
): string[] {
	return observation?.status === ReconcileStatus.CONVERGED
		? observation.resources.map((item) => item.resource).sort()
		: [];
}

function isDigest(value: string): value is Digest {
	return /^sha256:[0-9a-f]{64}$/.test(value);
}

function activeResourceIds(
	history: readonly EventEnvelope[],
	deploymentId: string,
	tenant: string,
): string[] {
	const recorded = deploymentViewProjection.get(
		deploymentViewProjection.fold(
			history.filter((event) => event.tenant === tenant),
		),
		deploymentId,
	);
	return Object.entries(recorded?.resources ?? {})
		.filter(
			([, state]) =>
				state === "provisioned" ||
				state === "destroying" ||
				state === "reconciliation-required",
		)
		.map(([name]) => name)
		.sort();
}

function createDesiredStateDriver(
	delivery: YardDelivery,
	store: YardRuntime["store"],
): DesiredStateDriver {
	const { cd } = delivery;
	const now = delivery.now ?? (() => Date.now());
	const maxPasses = Math.max(1, delivery.maxPasses ?? DELIVERY_MAX_PASSES);
	const campFor = delivery.campFor ?? ((deploymentId: string) => deploymentId);
	const encoder = new TextEncoder();

	function contextFor(session: YardSession): CdContext {
		return { tenant: session.tenant, principal: session.principal, now };
	}

	async function emitMetrics(
		verb: "up" | "down",
		outcome: string,
		passes: number,
		startedMs: number,
		emit: (event: ProgressEvent) => void,
	): Promise<void> {
		if (!delivery.telemetry) return;
		const atMs = now();
		const attributes = { verb, outcome };
		const points: OtelMetricPoint[] = [
			{
				name: DELIVERY_METRIC.outcome,
				kind: "counter",
				value: 1,
				unit: "{delivery}",
				atMs,
				attributes,
			},
			{
				name: DELIVERY_METRIC.passes,
				kind: "histogram",
				value: passes,
				unit: "{pass}",
				atMs,
				attributes,
			},
			{
				name: DELIVERY_METRIC.duration,
				kind: "histogram",
				value: Math.max(0, atMs - startedMs),
				unit: "ms",
				atMs,
				attributes,
			},
		];
		try {
			await delivery.telemetry.metrics(points);
		} catch (error) {
			emit({
				type: "telemetry.Unavailable",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async function parseBuiltBuild(
		bytes: Uint8Array,
		bindleName: string,
		declarationHash: Digest,
	): Promise<BuildManifestRecord | Refused> {
		const parsed = delivery.buildManifest.parse(bytes);
		if (!parsed.ok)
			return refusal(
				DELIVERY_REFUSAL.buildInvalid,
				`${BUILD_FILE} is not a ${BUILD_MANIFEST_SCHEMA} document`,
				`Delete ${BUILD_FILE} and run \`hobo build\` again.`,
				parsed.reasons,
			);
		const built = parsed.value;
		if (built.declarationHash !== declarationHash)
			return refusal(
				DELIVERY_REFUSAL.buildStale,
				`${BUILD_FILE} was built for declaration ${built.declarationHash}; the project now declares ${declarationHash}`,
				"Run `hobo build` so the build matches the current hobo.bindle.json, then `hobo up`.",
			);
		if (built.bindle !== bindleName)
			return refusal(
				DELIVERY_REFUSAL.buildForeign,
				`${BUILD_FILE} names Bindle ${built.bindle}; this project is ${bindleName}`,
				"Run `hobo build` in this project so its build names this Bindle.",
			);
		for (const artifact of built.artifacts)
			if (
				!isDigest(artifact.digest) ||
				!(await cd.artifacts.has(artifact.digest))
			)
				return refusal(
					DELIVERY_REFUSAL.artifactMissing,
					`artifact ${artifact.name} (${artifact.digest}) is not in the ${cd.artifacts.backend} artifact store`,
					"Run `hobo build` against the configured artifact store, then `hobo up`.",
				);
		return built;
	}

	async function recordLocal(
		bindle: HoboManifest,
		bindleName: string,
		options: DeliverOptions,
		ctx: CdContext,
	): Promise<BuildRecord | Refused> {
		const declarationHash = canonicalManifestHash(bindle);
		const labels: Record<string, string> = options.anonymous
			? { [ANONYMOUS_LABEL]: "true" }
			: {};
		let manifest: BuildManifestRecord;
		if (options.buildManifest) {
			const built = await parseBuiltBuild(
				options.buildManifest,
				bindleName,
				declarationHash,
			);
			if ("refused" in built) return built;
			manifest = create(BuildManifestRecordSchema, {
				...built,
				labels: { ...built.labels, ...labels },
			});
		} else {
			manifest = create(BuildManifestRecordSchema, {
				schemaVersion: BUILD_MANIFEST_SCHEMA,
				bindle: bindleName,
				declarationHash,
				artifacts: [],
				labels,
			});
		}
		const stored = await cd.artifacts.put(
			encoder.encode(serializeManifest(bindle)),
			{
				name: DECLARATION_ARTIFACT,
				kind: ArtifactKind.SOURCE_TREE,
				mediaType: DECLARATION_MEDIA_TYPE,
			},
			ctx,
		);
		if (stored.digest !== declarationHash)
			return refusal(
				DELIVERY_REFUSAL.declarationMismatch,
				`the artifact store addressed the declaration as ${stored.digest}, expected ${declarationHash}`,
				"Configure an artifact store that addresses bytes by their sha256 digest.",
			);
		const recorded = await cd.build.record(
			{ manifest, origin: BuildOrigin.LOCAL_BUILD },
			ctx,
		);
		if (!recorded.ok)
			return refusal(
				DELIVERY_REFUSAL.buildRefused,
				"the build ledger refused the LOCAL_BUILD build",
				recorded.reasons[0]?.remediation ??
					"Fix the reasons listed, then rerun `hobo up`.",
				recorded.reasons,
			);
		return recorded.value;
	}

	async function selectBuild(
		to: string,
		bindleName: string,
	): Promise<BuildRecord | Refused> {
		const byId = isDigest(to) ? await cd.build.get(buildIdOf(to)) : undefined;
		const found = byId ?? (await cd.build.getByAlias(to));
		if (!found)
			return refusal(
				DELIVERY_REFUSAL.buildUnknown,
				`no recorded build has id or alias ${to}`,
				"List recorded builds with `hobo cd build list` and pass its id or alias to `--to`.",
			);
		if (found.manifest?.bindle !== bindleName)
			return refusal(
				DELIVERY_REFUSAL.buildForeign,
				`Build ${found.alias} belongs to Bindle ${found.manifest?.bindle ?? ""}, not ${bindleName}`,
				"Pass a revision recorded for this project (`hobo cd build list`).",
			);
		return found;
	}

	async function converge(input: {
		campId: CampId;
		baseSetId: string | undefined;
		promotionId: PromotionId | undefined;
		reconciler: CampReconciler;
		ctx: CdContext;
		emit: (event: ProgressEvent) => void;
	}): Promise<Converged> {
		const { campId, ctx, emit } = input;
		let announced = input.baseSetId;
		let lastStatus: ReconcileStatus | undefined;
		let set: SetRecord | undefined;
		let observation: ReconcileObservationRecord | undefined;
		let promotion: PromotionRecord | undefined;
		for (let pass = 1; pass <= maxPasses; pass += 1) {
			await cd.promotions.tick(ctx);
			promotion = input.promotionId
				? await cd.promotions.get(input.promotionId)
				: undefined;
			if (promotion && FAILED_PROMOTION.has(promotion.state))
				return { passes: pass, failed: promotion };
			set = await cd.desired.current(campId);
			if (set && set.setId !== announced) {
				announced = set.setId;
				emit({
					type: "set.Created",
					detail: `${set.setId} (build ${set.buildId}, origin ${SetOrigin[set.origin]})`,
				});
			}
			const applied =
				input.promotionId === undefined ||
				(set !== undefined && set.setId !== input.baseSetId);
			if (!applied) {
				if (promotion && HELD_PROMOTION.has(promotion.state))
					return { passes: pass, held: promotion, promotion };
				continue;
			}
			observation = await input.reconciler.reconcileOnce(campId, ctx);
			if (observation.status !== lastStatus) {
				lastStatus = observation.status;
				emit({
					type: STATUS_EVENT[observation.status],
					detail:
						observation.reasons.length > 0
							? observation.reasons
									.map((item) => `${item.code}: ${item.message}`)
									.join("; ")
							: `${ReconcileStatus[observation.status]} ${observation.setId}`,
				});
			}
			if (
				set &&
				observation.setId === set.setId &&
				(observation.status === ReconcileStatus.CONVERGED ||
					observation.status === ReconcileStatus.BLOCKED)
			)
				return { passes: pass, set, observation, promotion };
		}
		return { passes: maxPasses, set, observation, promotion };
	}

	async function planOf(set: SetRecord): Promise<DeploymentPlan> {
		return (await cd.desired.resolved(set)).plan;
	}

	async function recoverableResources(
		set: SetRecord,
		status: ReconcileObservationRecord | undefined,
		plan: DeploymentPlan,
	): Promise<string[]> {
		const inventory = status?.resources.map((item) => item.resource) ?? [];
		const declared = new Set(plan.resources.map((item) => item.name));
		const undeclared = inventory.filter((name) => !declared.has(name));
		if (
			status?.setId === set.setId &&
			(status.status === ReconcileStatus.CONVERGED ||
				status.status === ReconcileStatus.DRIFTED)
		)
			return [
				...undeclared,
				...plan.resources
					.filter(requiresRecoveryEvidence)
					.map((resource) => resource.name)
					.filter((name) => inventory.includes(name)),
			];
		const plans = await Promise.all(
			(await cd.desired.history(campIdOf(set.campId))).map(planOf),
		);
		return [
			...new Set([
				...undeclared,
				...[plan, ...plans].flatMap((item) =>
					item.resources
						.filter(requiresRecoveryEvidence)
						.map((resource) => resource.name),
				),
			]),
		];
	}

	async function declarationOf(
		build: BuildRecord,
	): Promise<HoboManifest | undefined> {
		const digest = build.manifest?.declarationHash;
		if (!digest || !isDigest(digest)) return undefined;
		const bytes = await cd.artifacts.get(digest);
		if (!bytes) return undefined;
		try {
			const declaration = parseManifest(
				JSON.parse(new TextDecoder().decode(bytes)),
			);
			return canonicalManifestHash(declaration) === digest
				? declaration
				: undefined;
		} catch {
			return undefined;
		}
	}

	async function needsCompletePrune(
		set: SetRecord,
		build: BuildRecord,
	): Promise<boolean> {
		const declaration = await declarationOf(build);
		if (!declaration) return true;
		try {
			const declared = new Set(
				lowerManifest(declaration).map((resource) => resource.name),
			);
			return (await planOf(set)).resources.some(
				(resource) => !declared.has(resource.name),
			);
		} catch {
			return true;
		}
	}

	function reconcilerFor(campId: CampId, deploymentId: string): CampReconciler {
		return cd.createReconciler({
			mode: ReconcilerMode.CONDUCTOR,
			reconcilerId: reconcilerIdOf(`hobo-up.${deploymentId}`),
			campIds: [campId],
			holderId: `hobo-up.${process.pid}`,
		});
	}

	function modeOf(options: DeliverOptions): DeliveryMode {
		if (options.rollback) return "rollback";
		if (options.to !== undefined) return "to";
		return options.anonymous ? "anonymous" : "up";
	}

	function statusOf(
		set: SetRecord,
		observation: ReconcileObservationRecord,
	): UpRealized["status"] {
		if (observation.setId !== set.setId) return "waiting";
		if (observation.status === ReconcileStatus.CONVERGED) return "deployed";
		if (observation.status === ReconcileStatus.BLOCKED) return "needs-human";
		return "waiting";
	}

	async function canVacate(deploymentId: string, setId: string | undefined) {
		const campId = campIdOf(campFor(deploymentId));
		if (
			(await cd.promotions.list({ campId })).some(({ state }) =>
				WAITING_PROMOTION.has(state),
			)
		)
			return false;
		return (await cd.desired.current(campId))?.setId === setId;
	}

	return {
		canVacate,

		async running(deploymentId) {
			const current = await cd.desired.current(campIdOf(campFor(deploymentId)));
			return suppliedBy(
				current ? (await cd.desired.resolved(current)).matches : [],
			);
		},

		async up(bindle, options, { take, release }) {
			const startedMs = now();
			const { deploymentId, session } = options;
			const campId = campIdOf(campFor(deploymentId));
			const ctx = contextFor(session);
			const progress: ProgressEvent[] = [];
			const emit = (event: ProgressEvent) => {
				progress.push(event);
				options.onProgress?.(event);
			};
			const mode = modeOf(options);
			const deploymentMode = options.config?.mode ?? "incremental";
			const finish = async (
				result: UpResult,
				receipt: Omit<DeliveryReceipt, "campId" | "mode">,
			): Promise<DriverUp> => {
				await emitMetrics(
					"up",
					result.status === "rejected"
						? `rejected:${receipt.refusal ?? "plan"}`
						: result.status,
					receipt.passes,
					startedMs,
					emit,
				);
				return { result, receipt: { campId, mode, ...receipt } };
			};
			const refuse = (refused: Refused, passes = 0) =>
				finish(refusedResult(deploymentId, refused), {
					passes,
					refusal: refused.code,
				});

			const before = await cd.desired.current(campId);
			const baseline = resourceNames(await cd.desired.status(campId));
			let build: BuildRecord | undefined;
			let promotionId: PromotionId | undefined;
			let withdraw = async () => {};
			if (mode === "rollback") {
				if (
					!before ||
					before.predecessorSetId === "" ||
					before.origin === SetOrigin.TEARDOWN
				)
					return refuse(
						refusal(
							DELIVERY_REFUSAL.rollbackUnavailable,
							`Camp ${campId} has no deployed predecessor Set to roll back to`,
							"Deploy at least two revisions with `hobo up` first, or pin one with `hobo up --to <build|alias>`.",
						),
					);
				await take();
				const rolled = await cd.promotions.rollback(
					{
						campId,
						reason: "hobo up --rollback",
						idempotencyKey: `up-rollback|${campId}|${before.setId}`,
					},
					ctx,
				);
				if (!rolled.ok)
					return refuse(
						refusal(
							DELIVERY_REFUSAL.promotionRefused,
							`rollback of Camp ${campId} was refused`,
							rolled.reasons[0]?.remediation ??
								"Fix the reasons listed, then rerun `hobo up --rollback`.",
							rolled.reasons,
						),
					);
				promotionId = promotionIdOf(rolled.value.promotionId);
				emit({
					type: "env.PromoteRequested",
					detail: `rollback ${promotionId} of Camp ${campId}`,
				});
			} else {
				const bindleName = deploymentId;
				const selected =
					options.to !== undefined
						? await selectBuild(options.to, bindleName)
						: await recordLocal(bindle, bindleName, options, ctx);
				if ("refused" in selected) return refuse(selected);
				const declared =
					options.to === undefined ? bindle : await declarationOf(selected);
				if (!declared)
					return refuse(
						refusal(
							DELIVERY_REFUSAL.declarationMismatch,
							`the declaration of build ${selected.buildId} is missing or does not match its digest`,
							"Restore the declaration the build names, or deploy the current Bindle with `hobo up`.",
						),
					);
				const serving =
					before !== undefined && before.origin !== SetOrigin.TEARDOWN;
				const admission = await release(
					declared,
					serving,
					await delivery.campConfig?.(campId),
				);
				if (admission.refused)
					return finish(admission.refused, {
						passes: 0,
						buildId: selected.buildId,
						alias: selected.alias,
					});
				withdraw = () =>
					admission.withdraw(() => canVacate(deploymentId, before?.setId));
				await take();
				build = selected;
				emit({
					type: "build.Recorded",
					detail: `${build.buildId} (${build.alias}) ${BuildOrigin[build.origin]}`,
				});
				const alreadyDesired =
					before !== undefined &&
					before.buildId === build.buildId &&
					before.origin !== SetOrigin.TEARDOWN &&
					(deploymentMode !== "complete" ||
						!(await needsCompletePrune(before, build)));
				if (!alreadyDesired) {
					const promoted = await cd.promotions.promote(
						{
							buildId: buildIdOf(build.buildId),
							targets: [campId],
							idempotencyKey: `up|${campId}|${build.buildId}|${before?.setId ?? "genesis"}|${deploymentMode}`,
							intent: "up",
							deploymentMode,
						},
						ctx,
					);
					if (!promoted.ok) {
						await withdraw();
						return refuse(
							refusal(
								DELIVERY_REFUSAL.promotionRefused,
								`promotion of ${build.alias} into Camp ${campId} was refused`,
								promoted.reasons[0]?.remediation ??
									"Fix the reasons listed, then rerun `hobo up`.",
								promoted.reasons,
							),
						);
					}
					promotionId = promotionIdOf(promoted.value.promotionId);
					emit({
						type: "env.PromoteRequested",
						detail: `${promotionId} ${PromotionState[promoted.value.state]}`,
					});
				}
			}

			const outcome = await converge({
				campId,
				baseSetId: before?.setId,
				promotionId,
				reconciler: reconcilerFor(campId, deploymentId),
				ctx,
				emit,
			});
			if (outcome.failed) {
				await withdraw();
				return refuse(
					refusal(
						DELIVERY_REFUSAL.promotionRefused,
						`promotion ${outcome.failed.promotionId} ended ${PromotionState[outcome.failed.state]}`,
						outcome.failed.reasons[0]?.remediation ??
							"Inspect it with `hobo cd status`, fix the cause, then rerun `hobo up`.",
						outcome.failed.reasons,
					),
					outcome.passes,
				);
			}
			if (outcome.held || !outcome.set || !outcome.observation) {
				const state =
					outcome.held?.state ??
					outcome.promotion?.state ??
					PromotionState.QUEUED;
				return refuse(
					refusal(
						DELIVERY_REFUSAL.promotionHeld,
						`promotion ${promotionId ?? ""} has not applied (${PromotionState[state]})`,
						"Approve it or wait for the change window (`hobo cd status` shows it), then rerun `hobo up`.",
						outcome.held?.reasons ?? [],
					),
					outcome.passes,
				);
			}
			const { set, observation } = outcome;
			const provisioned = resourceNames(observation);
			for (const name of provisioned)
				if (!baseline.includes(name))
					emit({
						type: "resource.Provisioned",
						resourceId: name,
						detail: `converged in Camp ${campId}`,
					});
			const selectedBuild =
				build ?? (await cd.build.get(buildIdOf(set.buildId)));
			return finish(
				{
					status: statusOf(set, observation),
					deploymentId,
					planHash: set.planHash,
					plan: await planOf(set),
					provisioned,
					progress,
				},
				{
					passes: outcome.passes,
					promotionId,
					buildId: set.buildId,
					alias: selectedBuild?.alias,
					setId: set.setId,
					claimHint: mode === "anonymous" ? ANONYMOUS_CLAIM_HINT : undefined,
				},
			);
		},

		async resources(deploymentId: string): Promise<DeliveredResource[]> {
			const campId = campIdOf(campFor(deploymentId));
			const set = await cd.desired.current(campId);
			const status = await cd.desired.status(campId);
			const plan =
				set && set.origin !== SetOrigin.TEARDOWN
					? await planOf(set)
					: undefined;
			const holdingData = new Set(
				set && plan ? await recoverableResources(set, status, plan) : [],
			);
			const present = status?.resources.map(({ resource }) => resource) ?? [];
			return [...new Set([...present, ...holdingData])]
				.sort()
				.map((name) => ({ name, holdsData: holdingData.has(name) }));
		},

		async down(
			{ deploymentId, session, recoveryEvidence = [], onProgress },
			activeResources,
		) {
			const startedMs = now();
			const campId = campIdOf(campFor(deploymentId));
			const ctx = contextFor(session);
			const progress: ProgressEvent[] = [];
			const emit = (event: ProgressEvent) => {
				progress.push(event);
				onProgress?.(event);
			};
			const finish = async (
				result: DownResult,
				receipt: Omit<DeliveryReceipt, "campId" | "mode">,
			): Promise<DriverDown> => {
				await emitMetrics(
					"down",
					result.status,
					receipt.passes,
					startedMs,
					emit,
				);
				return { result, receipt: { campId, mode: "down", ...receipt } };
			};
			const before = await cd.desired.current(campId);
			const status = await cd.desired.status(campId);
			const nothing = (): DownResult => ({
				status: "destroyed",
				deploymentId,
				destroyed: [],
				progress,
			});
			const blocked = (
				names: readonly string[],
				detail: string,
				receipt: Omit<DeliveryReceipt, "campId" | "mode">,
			) => {
				for (const name of names)
					emit({
						type: "deployment.TeardownBlocked",
						resourceId: name,
						detail,
					});
				return finish(
					{
						status: "needs-human",
						deploymentId,
						destroyed: [],
						unverifiedResources: names,
						progress,
					},
					{ ...receipt, refusal: DELIVERY_REFUSAL.teardownUnverified },
				);
			};
			const tornDown = before?.origin === SetOrigin.TEARDOWN;
			const alreadyDestroyed =
				tornDown &&
				status?.setId === before.setId &&
				status.status === ReconcileStatus.CONVERGED;

			const inventory = new Set(
				status?.resources
					.filter(
						(item) => item.physicalId === `${deploymentId}/${item.resource}`,
					)
					.map((item) => item.resource),
			);
			const unmanaged = activeResources.filter(
				(name) => !before || alreadyDestroyed || !inventory.has(name),
			);
			if (unmanaged.length > 0)
				return blocked(
					unmanaged,
					`Deployment ${deploymentId} records this resource as active. Camp ${campId} has no teardown inventory for that physical resource.`,
					{ passes: 0, setId: before?.setId },
				);
			if (!before) return finish(nothing(), { passes: 0 });
			if (alreadyDestroyed)
				return finish(nothing(), { passes: 0, setId: before.setId });

			const baseline = resourceNames(status);
			const plan = tornDown ? undefined : await planOf(before);
			const order = plan ? [...plan.dependencyOrder].reverse() : baseline;
			let promotionId: PromotionId | undefined;
			if (plan) {
				const missingRecoveryEvidence = await recordRecoveryEvidence(
					store,
					deploymentId,
					(await recoverableResources(before, status, plan)).map(
						(resourceId) => ({ resourceId, subject: before.setId }),
					),
					recoveryEvidence,
					{
						tenant: session.tenant,
						actor: session.principal,
						correlationId: `down:${deploymentId}`,
					},
				);
				if (missingRecoveryEvidence.length > 0) {
					for (const name of missingRecoveryEvidence)
						emit({
							type: "deployment.TeardownBlocked",
							resourceId: name,
							detail: `Set ${before.setId} needs a backup, rollback or waiver statement for this resource.`,
						});
					return finish(
						{
							status: "needs-human",
							deploymentId,
							destroyed: [],
							missingRecoveryEvidence,
							progress,
						},
						{
							passes: 0,
							setId: before.setId,
							refusal: DELIVERY_REFUSAL.teardownEvidenceMissing,
						},
					);
				}
				const latest = await cd.desired.current(campId);
				if (latest?.setId !== before.setId) {
					emit({
						type: "deployment.TeardownBlocked",
						detail: `Camp ${campId} moved from Set ${before.setId} to ${latest?.setId ?? "none"} while its evidence was checked. Rerun the teardown.`,
					});
					return finish(
						{ status: "needs-human", deploymentId, destroyed: [], progress },
						{ passes: 0, setId: latest?.setId },
					);
				}
				const promoted = await cd.promotions.promote(
					{
						buildId: buildIdOf(before.buildId),
						targets: [campId],
						idempotencyKey: `down|${campId}|${before.setId}`,
						intent: "down",
					},
					ctx,
				);
				if (!promoted.ok) {
					for (const item of promoted.reasons)
						emit({
							type: "env.PromoteRejected",
							detail: `${item.code}: ${item.message} (${item.remediation})`,
						});
					return finish(
						{ status: "needs-human", deploymentId, destroyed: [], progress },
						{ passes: 0, refusal: DELIVERY_REFUSAL.promotionRefused },
					);
				}
				promotionId = promotionIdOf(promoted.value.promotionId);
				emit({
					type: "env.PromoteRequested",
					detail: `teardown ${promotionId} of Camp ${campId}`,
				});
			}
			const outcome = await converge({
				campId,
				baseSetId: promotionId ? before.setId : undefined,
				promotionId,
				reconciler: reconcilerFor(campId, deploymentId),
				ctx,
				emit,
			});
			const converged =
				outcome.set !== undefined &&
				outcome.set.origin === SetOrigin.TEARDOWN &&
				outcome.observation?.setId === outcome.set.setId &&
				outcome.observation.status === ReconcileStatus.CONVERGED;
			if (converged) {
				const outstanding = activeResourceIds(
					await collectStream(store, `deployment:${deploymentId}`),
					deploymentId,
					session.tenant,
				);
				if (outstanding.length > 0)
					return blocked(
						outstanding,
						`Camp ${campId} reports teardown convergence, but deployment ${deploymentId} still records this resource as active.`,
						{ passes: outcome.passes, promotionId, setId: outcome.set?.setId },
					);
			}
			const remaining = new Set(resourceNames(outcome.observation));
			const gone = new Set(
				converged ? baseline.filter((name) => !remaining.has(name)) : [],
			);
			const destroyed = [
				...order.filter((name) => gone.has(name)),
				...[...gone].filter((name) => !order.includes(name)).sort(),
			];
			for (const name of destroyed)
				emit({
					type: "resource.Destroyed",
					resourceId: name,
					detail: `removed from Camp ${campId}`,
				});
			const refused = outcome.failed ?? outcome.held;
			if (refused)
				emit({
					type: "deployment.TeardownBlocked",
					detail:
						refused.reasons[0]?.message ??
						`promotion ${refused.promotionId} is ${PromotionState[refused.state]}`,
				});
			return finish(
				{
					status: converged ? "destroyed" : "needs-human",
					deploymentId,
					destroyed,
					progress,
				},
				{
					passes: outcome.passes,
					promotionId,
					buildId: before.buildId,
					setId: outcome.set?.setId,
					refusal: refused ? DELIVERY_REFUSAL.promotionRefused : undefined,
				},
			);
		},
	};
}

export function campIdOf(value: string): CampId {
	// SAFETY: a Camp id is an opaque string; the brand marks where it came from.
	return value as CampId;
}

function buildIdOf(value: string): BuildId {
	return value as BuildId;
}

function promotionIdOf(value: string): PromotionId {
	// SAFETY: promotion ids come from the PromotionService's own records.
	return value as PromotionId;
}

function reconcilerIdOf(value: string): ReconcilerId {
	// SAFETY: the conductor id is deterministic per deployment.
	return value as ReconcilerId;
}
