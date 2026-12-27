import { createHttpTransport } from "@hobo/cd-core/agent";
import { sourceAdapterFactories } from "@hobo/cd-source-adapters";
import {
	type MachineAgentHost,
	machineAgentRealizer,
} from "./cd-machine-agent.js";
import {
	bindMachineEnrollment,
	machineEnrollment,
	runMachineMember,
} from "./cd-machine-enrollment.js";
import { machineOriginPort, startMachineOrigin } from "./cd-machine-origin.js";
import type { YardDriver, YardEnrollment } from "./cd-production-yard.js";
import { checkYardCapacity } from "./cd-yard-selection.js";

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: config files and CLI flags read here are untrusted JSON narrowed before use; @hobo/cd-kube-fleet parses each realizer record itself. */

import { create } from "@bufbuild/protobuf";
import type { CdIssuerSigningKey } from "@hobo/cd";
import {
	type ActionEndpointRecord,
	type ActionExecutor,
	ArtifactKind,
	type BuildId,
	BuildOrigin,
	type BuildRecord,
	type BuildSourceRecord,
	type CampId,
	type CampMembers,
	type CampReconciler,
	type CampTopology,
	CD_EVENTS,
	CD_STREAMS,
	type CdContext,
	type CredentialResolver,
	type DeliveryFleet,
	type DeltaRecord,
	DeltaRecordSchema,
	type DesiredStateReader,
	type Outcome,
	type PromotionService,
	type RealizeInput,
	type Realizer,
	type ReasonRecord,
	ReasonRecordSchema,
	type ReasonStructuredDetail,
	type ReconcileObservationRecord,
	ReconcileObservationRecordSchema,
	type ReconcilerId,
	ReconcilerMode,
	ReconcileStatus,
	ResourceObservationSchema,
	type SetRecord,
	type SetResolver,
	type TelemetrySink,
	type TopologyReader,
	type VerifyPort,
} from "@hobo/cd-core";
import { createCdBaselinePack } from "@hobo/cd-core/authz";
import {
	artifactStoreConfig,
	type CdComposeAdapters,
	type CdComposeConfig,
	type CdHostInputs,
	type ComposedContinuousDelivery,
	composeContinuousDelivery,
	conductorFor,
	createJournalRailCatalog,
	createJournalRailEventReader,
	createSimulatedRealizer,
	defaultCdAdapters,
	defaultCdFactories,
	type FanoutCostAuthority,
	parseCdComposeConfig,
	unconfiguredSuites,
	unroutedNotifications,
} from "@hobo/cd-core/compose";
import type { Escalations } from "@hobo/cd-core/escalation";
import { createFailoverController } from "@hobo/cd-core/failover";
import { createPipelineController } from "@hobo/cd-core/pipelines";
import { createPlacementEngine } from "@hobo/cd-core/placement";
import {
	createHookRunner,
	createHttpActionExecutor,
	createPromotionService,
	deltaIdFor,
	diffResolvedSets,
	foldPromotion,
	PLANNING_REASON,
	type PromotionServiceDeps,
	promotionIdFor,
	STEP,
} from "@hobo/cd-core/promotion";
import { createDriftPolicy } from "@hobo/cd-core/reconcile";
import type { CanaryTrialOptions } from "@hobo/cd-core/rollout";
import { foldCampStatus } from "@hobo/cd-core/sets";
import { definitionDigest } from "@hobo/cd-core/sources";
import type { ReleaseWatchOptions } from "@hobo/cd-core/telemetry";
import { artifactRegistryVerifiers } from "@hobo/cd-package-registries/artifacts";
import { registrySources } from "@hobo/cd-package-registries/sources";
import {
	ociStructuredScopePayload,
	releaseBuildRefusalOf,
	releaseBuildStructuredFromFields,
	releaseDiagnostics,
} from "@hobo/cd-release";
import { readS3ArtifactSelection } from "@hobo/cd-s3";
import {
	RUNNER_FLEET_BINDLE,
	RUNNER_HOST_PRODUCT_ID,
	RUNNER_RELEASE_ARTIFACTS,
	type RunnerHostPorts,
	runnerFleetDeclaration,
	runnerHostIdForCamp,
	runnerHostRealizationParameters,
} from "@hobo/ci-gh-actions/runner-host";
import { GithubPagesRefusal } from "@hobo/cloud-github";
import {
	declareLatin1Transport,
	isLatin1Transport,
	OciRegistryRefusal,
} from "@hobo/cloud-oci-registry";
import type { YardDeployment } from "@hobo/commands";
import {
	createRegistryFromProviders,
	createResolvedDeploymentSet,
	type PlannerRegistry,
	type RegistrableProvider,
	type ResolvedDeploymentSet,
} from "@hobo/control-plane";
import { suppliedBy } from "@hobo/control-plane/catalogs";
import { GITHUB_APP_CREDENTIAL_SCHEME } from "@hobo/secrets-locators/github-app";
import {
	type JsonObject as CdJsonObject,
	createBoundedFetchTransport,
	type DurableEventStore,
	type HttpTransport,
	type PrincipalRef,
	parseResolveRequest,
	ResolverError,
	type StreamHead,
} from "@hobo-labs/core";
import type { PolicyPack } from "@hobo-labs/engine/contracts";
import type { Yard } from "@hobo-labs/platform-sdk/orchestration";
import { canonicalManifestHash } from "@hobo-labs/sdk";
import { agentRealizer } from "./cd-agent.js";
import {
	createRunnerHostVerifySuite,
	withRunnerHostHealthIngest,
} from "./cd-agent-runner-host.js";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
	BINDLE_DESCRIPTOR,
	readApplication,
} from "./cd-application.js";
import { applicationServices } from "./cd-application-services.js";
import {
	applicationGrant,
	applicationRealizer,
	type PlayContext,
} from "./cd-application-target.js";
import { canaryTrialOptions, canaryTrialRefusal } from "./cd-canary-trial.js";
import {
	declaredRailCatalog,
	loadDeclaredRails,
	memoizedImporter,
} from "./cd-declared-rails.js";
import {
	defaultModuleImporter,
	type ModuleImporter,
} from "./cd-delivery-module.js";
import type { AgentRunFlags, CdDeployHost } from "./cd-deploy.js";
import { UNRESTRICTED_SUBJECT } from "./cd-fanout.js";
import {
	composeGitopsCamps,
	GITOPS_REMEDIATIONS,
	gitopsPlannerProviders,
	loadGitopsPublishers,
	undeclaredPublisher,
} from "./cd-gitops-camps.js";
import { createCdGovernance } from "./cd-governance.js";
import {
	bindAppleObservation,
	bindNativeRelease,
	bindNativeTarget,
	type NativeReleaseHost,
} from "./cd-native-release-bindings.js";
import { type OnCall, onCallChannel, readOnCall } from "./cd-on-call.js";
import { portPlannerProviders } from "./cd-planner-offerings.js";
import {
	createRepositoryPreviews,
	type PreviewAuthority,
} from "./cd-preview-release.js";
import {
	createPublishedUpdateAdapter,
	type PublishedUpdateHost,
} from "./cd-published-update.js";
import {
	createCdReleaseAdmission,
	openHomeReleases,
} from "./cd-release-admission.js";
import type { DesktopFeedTrust } from "./cd-release-feed.js";
import {
	bindHostedRelease,
	type HostedReleaseAuthority,
} from "./cd-release-hosts.js";
import {
	type AdoptGitDirectory,
	type ApplicationSources,
	bindApplicationSources,
	stageReleaseApplication,
} from "./cd-release-sources.js";
import {
	guardWatchApprovals,
	releaseWatchOptions,
	releaseWatchRefusal,
	unpagedWatch,
} from "./cd-release-watch.js";
import { RUNNER_RELEASE_TRUST } from "./cd-runner-release-trust.js";
import {
	type CdSecretReader,
	type CdStoreOpener,
	openCdStore,
} from "./cd-store.js";
import { injectedCdSvidIssuer, ownerCdSvidIssuer } from "./cd-svid-issuer.js";
import {
	loadTopologyFiles,
	mergeTopologyReaders,
	staticTopologyReader,
	TopologyConflictError,
	yardTopology,
} from "./cd-topology.js";
import { type YardCatalogs, yardCatalogs } from "./cd-yard-catalogs.js";
import {
	yardMigrationOrigin,
	yardMigrationPin,
	yardTrails,
} from "./cd-yard-migration.js";
import { resolveYardBinding } from "./cd-yard-release.js";
import type { YardRoute } from "./cd-yard-routes.js";
import {
	yardServing,
	yardTrafficAdapter,
	yardVerifySuite,
} from "./cd-yard-traffic.js";
import { readYardTrail, yardSource } from "./cd-yard-trail.js";
import { openHomeCatalogs } from "./home-catalogs.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import {
	OWNER_CREDENTIAL_SCHEME,
	OwnerCredentialUnavailable,
} from "./owner-store-session.js";
import {
	CATALOG_REALIZED_PRODUCTS,
	type CatalogBuild,
	type CatalogCampBinding,
	CatalogRealizerError,
	catalogCampBinding,
	catalogRealizedProvider,
} from "./provider-hosting-catalog.js";
import { deploymentOwner } from "./resolver-iac-provider.js";

export { CD_SVID_SIGNING_KEY } from "./cd-svid-issuer.js";

type EnrolledMachine = Readonly<
	{
		store: ComposedContinuousDelivery["scope"]["artifacts"];
	} & (
		| { host: MachineAgentHost }
		| { enrollment: NonNullable<Awaited<ReturnType<typeof machineEnrollment>>> }
	)
>;

export type CdRuntimeOptions = Readonly<{
	yardEnrollment?: YardEnrollment;
	machineAgent?: MachineAgentHost;
	releaseContent?: Parameters<
		typeof composeContinuousDelivery
	>[0]["releaseContent"];
	nativeRelease?: NativeReleaseHost;
	publishedUpdates?: PublishedUpdateHost;
	env: Readonly<Record<string, string | undefined>>;
	/** HOBO_HOME. */
	home: string;
	releaseHome?: string;
	cwd: string;
	/** `--simulate`: the only path to fixtures. */
	simulate: boolean;
	publicOrigin?: string;
	openSigningKey?: (origin: string) => Promise<CdIssuerSigningKey>;
	now?: () => number;
	principal?: PrincipalRef;
	playContext?: PlayContext;
	/** Share an already-open journal (e.g. the Yard runtime's, for `hobo up`). */
	store?: DurableEventStore;
	openStore?: CdStoreOpener;
	/**
	 * Reads the owner's secret store (a fleet member's connection string); a
	 * journal on a fleet cannot open without it.
	 */
	readSecret?: CdSecretReader;
	yards?: readonly Yard[];
	/**
	 * Topology files (`--yard`, HOBO_CD_TOPOLOGY): Yard modules or delivery
	 * modules exporting `yards`/`camps`, parsed once (cd-topology.ts).
	 */
	topologyFiles?: readonly string[];
	importModule?: ModuleImporter;
	/** Extra topology sources (e.g. an imported ClusterProfile inventory). */
	topology?: readonly TopologyReader[];
	http?: HttpTransport;
	verificationHttp?: HttpTransport;
	probeHttp?: HttpTransport;
	credentials?: CredentialResolver;
	desktopTrust?: DesktopFeedTrust;
	registry?: PlannerRegistry;
	realizers?: CdHostInputs["realizers"];
	routing?: CdHostInputs["routing"];
	gate?: Partial<CdHostInputs["gate"]>;
	policyPack?: PolicyPack;
	resolvePack?: CdHostInputs["resolvePack"];
	packs?: CdHostInputs["packs"];
	/**
	 * The pricing and Station budget authorities the fan-out aggregate gate
	 * reads (D20). Without them every fan-out promotion is refused before any
	 * Camp starts (`fanout-aggregate-quote-missing`); cost is never assumed zero.
	 */
	fanoutCost?: FanoutCostAuthority;
	deliveryHooks?: Pick<
		CdComposeAdapters,
		"suites" | "runbooks" | "notify" | "actions"
	>;
	trustPolicy?: CdJsonObject;
	applicationSources?: ApplicationSources;
	previewAuthority?: PreviewAuthority;
	hostedRelease?: Omit<HostedReleaseAuthority, "credentials" | "http">;
	readCiEvents?: Parameters<
		typeof composeContinuousDelivery
	>[0]["readCiEvents"];
	readCiArtifact?: Parameters<
		typeof composeContinuousDelivery
	>[0]["readCiArtifact"];
	runnerHost?: RunnerHostPorts;
	/** How an agent's realizer waits between observations (default: a timer). */
	sleep?: (ms: number) => Promise<void>;
	/**
	 * Where a failed runner-host health ingest is reported (default: one JSON
	 * line on stderr, event `hobo_cd_runner_host_ingest_failed`).
	 */
	onRunnerHostIngestError?: (error: Error) => void;
	fleet?: DeliveryFleet;
	members?: CampMembers;
}>;

export type CdRuntime = Readonly<{
	productionYard?: YardDriver;
	nativeRelease?: ReturnType<typeof bindNativeRelease>;
	publishedUpdates?: ReturnType<typeof createPublishedUpdateAdapter>;
	cd: ComposedContinuousDelivery;
	escalations?: Escalations;
	canaryTrials?: readonly CanaryTrialOptions[];
	releaseWatches?: readonly ReleaseWatchOptions[];
	hostRefusal?: string;
	releaseRetention?: ApplicationSources["retention"];
	hostedRelease?: (
		plan: Parameters<typeof bindHostedRelease>[1],
	) => ReturnType<typeof bindHostedRelease>;
	adoptGitDirectory?: AdoptGitDirectory;
	previewDelivery?: ReturnType<typeof createRepositoryPreviews>["handle"];
	config: CdComposeConfig;
	publicOrigin?: string;
	issuerKeyId?: string;
	issuerReady?: () => boolean;
	ctx: CdContext;
	host: CdDeployHost;
	campConfig: NonNullable<
		Extract<YardDeployment, { kind: "cd" }>["campConfig"]
	>;
	store: DurableEventStore;
	conductor(campIds: readonly CampId[], holderId?: string): CampReconciler;
	publisher(campIds: readonly CampId[], holderId?: string): CampReconciler;
	publishes(campId: CampId): boolean;
	maintainJournal?: () => Promise<void>;
	close(): Promise<void>;
}>;

/** The principal a CLI or MCP session acts as: an agent when HOBO_AGENT_ID is set (proposal-only by default, ADR-0094). */
export function cdPrincipal(
	env: Readonly<Record<string, string | undefined>>,
): PrincipalRef {
	const agent = env.HOBO_AGENT_ID?.trim();
	if (agent) return { kind: "agent", id: agent };
	const user = env.HOBO_USER?.trim() || env.USER?.trim() || "local-operator";
	return { kind: "user", id: user };
}

const PER_JOB_TOKEN = "GITHUB_TOKEN";

export function jobTokenCredentials(
	env: Readonly<Record<string, string | undefined>>,
): CredentialResolver {
	const host = hostCredentials();
	return {
		async resolve(ref: string, scope: string) {
			const name = ref.startsWith("env://")
				? ref.slice("env://".length)
				: undefined;
			if (name !== PER_JOB_TOKEN) return host.resolve(ref, scope);
			const token = env[PER_JOB_TOKEN];
			if (token === undefined || token === "")
				throw new Error(
					`credential ${ref} is the per-job GitHub token, which this run does not have`,
				);
			return { token };
		},
	};
}

export function hostCredentials(): CredentialResolver {
	return {
		async resolve(ref: string) {
			throw new OwnerCredentialUnavailable(
				ref,
				ref.startsWith(OWNER_CREDENTIAL_SCHEME) ||
					ref.startsWith(GITHUB_APP_CREDENTIAL_SCHEME)
					? "no-session"
					: ref.startsWith("env:")
						? "environment-ref"
						: "unsupported-ref",
			);
		},
	};
}

/** Telemetry when no OTLP endpoint is configured: nothing leaves the process. */
export const DISABLED_TELEMETRY: TelemetrySink = Object.freeze({
	spans: async () => {},
	metrics: async () => {},
});

function refusal(code: string, message: string, remediation: string) {
	return {
		ok: false as const,
		reasons: [create(ReasonRecordSchema, { code, message, remediation })],
	};
}

/** Open the composed CD runtime. */
export async function openCdRuntime(
	options: CdRuntimeOptions,
): Promise<Outcome<CdRuntime>> {
	let publicOrigin: string | undefined;
	if (options.publicOrigin !== undefined) {
		try {
			const origin = new URL(options.publicOrigin);
			if (
				origin.protocol !== "https:" ||
				origin.username ||
				origin.password ||
				origin.pathname !== "/" ||
				origin.search ||
				origin.hash
			)
				throw new Error("invalid public origin");
			publicOrigin = origin.origin;
		} catch {
			return refusal(
				"cd-public-origin-invalid",
				"the CD public origin must be an HTTPS origin without credentials, path, query, or fragment",
				"Configure the public HTTPS origin of the CD service before starting a public listener.",
			);
		}
	}
	if (options.openSigningKey && publicOrigin === undefined)
		return refusal(
			"cd-public-origin-invalid",
			"an injected CD signing authority requires a public HTTPS origin",
			"Configure the public HTTPS origin before opening the signing authority.",
		);
	const parsed = parseCdComposeConfig({
		readArtifactBackend: readS3ArtifactSelection,
		env: options.env,
		home: options.home,
		simulate: options.simulate,
	});
	if (!parsed.ok) return parsed;
	const config = parsed.value;
	let agentIssuer: Awaited<ReturnType<typeof ownerCdSvidIssuer>> | undefined;
	if (publicOrigin !== undefined) {
		try {
			if (options.openSigningKey) {
				const key = await options.openSigningKey(publicOrigin);
				agentIssuer = injectedCdSvidIssuer(key, publicOrigin);
			} else {
				if (!options.readSecret) throw new Error("CD owner store unavailable");
				agentIssuer = await ownerCdSvidIssuer(options.readSecret, publicOrigin);
			}
		} catch {
			return refusal(
				"cd-svid-issuer-unavailable",
				"the CD public service cannot load its owner-managed signing key",
				"Complete the HoBo owner setup and provision the CD signing key in the owner store before starting the public service.",
			);
		}
	}
	let retained = false;
	const releases = openHomeReleases(options.releaseHome ?? options.home);
	let opened: Awaited<ReturnType<CdStoreOpener>> | undefined;
	const openStore: CdStoreOpener = async (selection, clock, readSecret) => {
		opened = await (options.openStore ?? openCdStore)(
			selection,
			clock,
			readSecret,
		);
		return opened;
	};
	try {
		const result = await openComposedCdRuntime(
			{ ...options, openStore },
			config,
			publicOrigin,
			agentIssuer,
			releases,
		);
		retained = result.ok;
		return result;
	} catch {
		return refusal(
			"cd-runtime-unavailable",
			"The CD runtime could not be composed.",
			"Check the CD configuration and its service dependencies before retrying.",
		);
	} finally {
		if (!retained) {
			try {
				releases.close();
				await closeCdStore(opened);
			} finally {
				agentIssuer?.close();
			}
		}
	}
}

async function openComposedCdRuntime(
	options: CdRuntimeOptions,
	config: CdComposeConfig,
	publicOrigin: string | undefined,
	agentIssuer: Awaited<ReturnType<typeof ownerCdSvidIssuer>> | undefined,
	releases: ReturnType<typeof openHomeReleases>,
): Promise<Outcome<CdRuntime>> {
	// Declared topology is read before the journal opens: a malformed file
	// refuses the command with nothing opened.
	const enrollment = options.yardEnrollment;
	if (
		enrollment &&
		(options.simulate ||
			options.topologyFiles?.length ||
			options.topology?.length ||
			options.importModule ||
			options.yards?.length ||
			options.env.HOBO_CD_APPLICATION_TARGETS ||
			options.env.HOBO_CD_TOPOLOGY ||
			options.env.HOBO_CD_KUBE_FLEET ||
			config.stationId !== enrollment.station ||
			options.realizers ||
			options.registry)
	)
		throw new Error("Untrusted Yard configuration");
	const files = enrollment ? [enrollment.path] : (options.topologyFiles ?? []);
	// One evaluation per module: Camps and Rails are read from the same files.
	const importModule = memoizedImporter(
		enrollment?.importModule ?? options.importModule ?? defaultModuleImporter,
	);
	const declared = await loadTopologyFiles(files, {
		cwd: options.cwd,
		stationId: config.stationId,
		tenant: config.tenant,
		importModule,
	});
	if (!declared.ok) {
		const message = {
			"cd-topology-unreadable": "A CD topology file could not be read.",
			"cd-topology-invalid": "A CD topology declaration is invalid.",
			"cd-topology-station-mismatch":
				"A CD topology Camp belongs to another Station.",
		}[declared.code];
		return refusal(declared.code, message, declared.remediation);
	}
	if (enrollment && declared.actionExecutors?.length)
		return refusal(
			"cd-topology-invalid",
			"The release host cannot run action executors.",
			"Declare actionExecutors for a host that hobo serve cd runs.",
		);
	const canaryTrials = declared.canaryTrials ?? [];
	const trialRefusal = canaryTrialRefusal(canaryTrials, {
		camps: declared.value,
		routes: declared.routes,
		simulate: config.simulate,
		enrolled: enrollment !== undefined,
	});
	if (trialRefusal)
		return refusal(
			"cd-topology-invalid",
			trialRefusal,
			"Declare canaryTrials only for managed staging Camps with a Station traffic route, on a host that hobo serve cd runs.",
		);
	if (
		enrollment &&
		(!declared.routes?.size ||
			declared.value.some((c) => !declared.routes?.has(c.campId)))
	)
		throw new Error("Missing enrolled Yard");
	const declaredRails =
		files.length === 0
			? ({ ok: true, value: [] } as const)
			: await loadDeclaredRails(files, {
					cwd: options.cwd,
					stationId: config.stationId,
					importModule,
				});
	if (!declaredRails.ok)
		return refusal(
			declaredRails.code,
			"A CD Rail declaration could not be read or validated.",
			declaredRails.remediation,
		);
	const gitopsPublishers = await loadGitopsPublishers(files, {
		cwd: options.cwd,
		importModule,
	});
	if (!gitopsPublishers.ok)
		return refusal(
			gitopsPublishers.code,
			gitopsPublishers.message,
			gitopsPublishers.remediation,
		);
	let declaredTopology: TopologyReader;
	try {
		declaredTopology = staticTopologyReader([
			...yardTopology(options.yards ?? [], config.stationId),
			...declared.value,
		]);
	} catch (error) {
		if (error instanceof TopologyConflictError)
			return refusal(
				error.code,
				"A CD Camp is declared by more than one topology source.",
				error.remediation,
			);
		throw error;
	}
	const declaredCamps = await declaredTopology.camps();
	const undeclared = undeclaredPublisher(declaredCamps, gitopsPublishers.value);
	if (undeclared)
		return refusal(undeclared.code, undeclared.message, undeclared.remediation);
	const now = options.now ?? (() => Date.now());
	const principal = options.principal ?? cdPrincipal(options.env);
	let opened: Awaited<ReturnType<CdStoreOpener>> | undefined;
	let store = options.store;
	if (!store) {
		try {
			opened = await (options.openStore ?? openCdStore)(
				config.store,
				{ now },
				options.readSecret,
			);
		} catch {
			return refusal(
				"cd-store-unavailable",
				"The CD journal store could not be opened.",
				config.store.backend === "postgres-fleet"
					? "Keep each member's connection string in the secret store (entry HOBO_CD_POSTGRES_URL_<ID>), give the runtime access to the store, and check that a majority of members and witnesses are reachable on PostgreSQL 16 or later."
					: config.store.backend === "postgres"
						? "Check HOBO_CD_POSTGRES_URL reachability and that the server is PostgreSQL 16 or later."
						: "Check that HOBO_HOME is writable (or set HOBO_CD_SQLITE_PATH).",
			);
		}
		store = opened.store;
	}
	const base = { store, tenant: config.tenant, now };
	const http =
		options.http ??
		createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
	const credentials = options.credentials ?? hostCredentials();
	const onCall = readOnCall({
		env: options.env,
		simulate: config.simulate,
		store,
		credentials,
		http,
	});
	if (!onCall.ok) return onCall;
	const releaseWatches = declared.releaseWatches ?? [];
	const watchRefusal = releaseWatchRefusal(releaseWatches, {
		camps: declared.value,
		routes: declared.routes,
		trials: canaryTrials,
		simulate: config.simulate,
		enrolled: enrollment !== undefined,
		sqlite: "leaseMessages" in store,
	});
	const hostRefusal = unpagedWatch(releaseWatches, onCall.value !== undefined);
	if (watchRefusal)
		return refusal(
			"cd-topology-invalid",
			watchRefusal,
			"Declare releaseWatches only for managed Camps with a Station traffic route, on a host that hobo serve cd runs with the SQLite journal.",
		);
	const kube = await openKubeFleet({
		env: options.env,
		cwd: options.cwd,
		http,
		credentials,
		now,
	});
	if (kube && !kube.ok) {
		return kube;
	}
	const topology = mergeTopologyReaders([
		declaredTopology,
		...(kube?.value.topology ? [kube.value.topology] : []),
		...(options.topology ?? []),
	]);
	const rails = declaredRailCatalog(
		createJournalRailCatalog({ store }),
		declaredRails.value,
	);
	if (!rails.ok) {
		return {
			ok: false,
			reasons: rails.reasons.map((reason) =>
				create(ReasonRecordSchema, {
					code: reason.code,
					message: "The CD topology declares conflicting Rails.",
					remediation: reason.remediation,
				}),
			),
		};
	}
	const railCatalog = rails.value;
	const policyPack = options.policyPack ?? createCdBaselinePack();
	const resolvePack = options.resolvePack ?? (async () => policyPack);
	// Camps declared on a catalogued publication provider (npm, OCI registry,
	// GitHub Pages) are realized by that provider's shipped resolver.
	const nativeHost = options.nativeRelease;
	const nativeRuntime = () => ({
		cd,
		http,
		credentials,
		desktopTrust: options.desktopTrust,
		publishedUpdates: options.publishedUpdates,
		releaseRetention: options.applicationSources?.retention,
	});
	const applicationFile =
		enrollment?.file ?? options.env.HOBO_CD_APPLICATION_TARGETS?.trim();
	const applications = (
		scope: ComposedContinuousDelivery["scope"],
		fallback?: Realizer,
	) =>
		applicationRealizer(
			{
				scope,
				file: applicationFile ?? "",
				routes: declared.routes,
				station: config.stationId,
				...(enrollment && { authorize: enrollment.authorize }),
				...(options.desktopTrust
					? { desktopTrust: options.desktopTrust }
					: undefined),
				credentials: enrollment?.credentials(credentials) ?? credentials,
				http,
				id: (value) => value as BuildId,
				playContext: options.playContext,
				...(nativeHost && !config.simulate
					? {
							...(nativeHost.apple
								? { appleContext: bindAppleObservation(nativeHost.apple) }
								: undefined),
							nativeTarget: (...args) =>
								bindNativeTarget(nativeRuntime(), nativeHost)(...args),
						}
					: undefined),
			},
			fallback,
		);
	const gitopsCamps = composeGitopsCamps({
		camps: declaredCamps,
		publishers: gitopsPublishers.value,
		http,
		credentials,
	});
	const catalogCamps = declaredCamps.filter(
		(camp) =>
			camp.provider === APPLICATION_PROVIDER ||
			declared.routes?.has(camp.campId) ||
			catalogRealizedProvider(camp.provider) !== undefined,
	);
	// One conductor per runtime: a topology that needs both the kube fleet's
	// realizer and the catalog's is refused, never silently resolved to one.
	if (
		!config.simulate &&
		catalogCamps.length > 0 &&
		kube?.value.realizer &&
		!options.realizers?.conductor
	) {
		return refusal(
			"cd-conductor-conflict",
			"Publication Camps and a Kubernetes fleet both need the conductor realizer.",
			"Open publication Camps (--yard) and the Kubernetes fleet (HOBO_CD_KUBE_*) in separate hobo cd runs, or compose one conductor through options.realizers.",
		);
	}
	const realizers: CdHostInputs["realizers"] = {
		...(!config.simulate && catalogCamps.length > 0
			? {
					conductor: (scope: ComposedContinuousDelivery["scope"]) =>
						applications(
							scope,
							createCatalogResolverRealizer({
								store: base.store,
								topology,
								build: (id) => scope.build.get(id),
								artifacts: scope.artifacts,
								http,
								credentials,
								now,
							}),
						),
				}
			: undefined),
		...(config.simulate
			? { conductor: () => createSimulatedRealizer() }
			: undefined),
		...(kube?.value.realizer ? { conductor: kube.value.realizer } : undefined),
		...(gitopsCamps.campIds.size > 0
			? {
					publisher: () =>
						config.simulate ? createSimulatedRealizer() : gitopsCamps.realizer,
				}
			: undefined),
		...options.realizers,
	};
	// Matching offers each declared Camp kind exactly its own product: the
	// catalogued publication providers theirs, runner hosts the runner-host
	// product. Nothing else is offered.
	const plannerProviders = [
		...catalogPlannerProviders(catalogCamps, declared.routes),
		...runnerHostPlannerProviders(declaredCamps),
		...gitopsPlannerProviders(declaredCamps),
	];
	const registry =
		options.registry ??
		(plannerProviders.length > 0
			? createRegistryFromProviders(plannerProviders)
			: undefined);
	const sourceBound = new WeakMap<object, `sha256:${string}`>();
	const planner = registry ?? emptyRegistry();
	const catalogs = yardCatalogs(
		openHomeCatalogs(store, options.releaseHome ?? options.home),
		planner,
		declared.routes,
	);
	const host: CdHostInputs = {
		store,
		railCatalog,
		resolvePack,
		packs: options.packs ?? (async () => []),
		realizers,
		...(options.routing ? { routing: options.routing } : undefined),
		planning: {
			registry: planner,
			catalogs,
			// The digest `hobo build` records as `declaration_hash` (D13), or the
			// source definition's for a Bindle declared with its source.
			declarationDigest: (declaration) =>
				sourceBound.get(declaration) ?? canonicalManifestHash(declaration),
			async declaration(build: BuildRecord) {
				const bytes = await cd.artifacts.get(
					build.manifest?.declarationHash as `sha256:${string}`,
				);
				const { parseManifest } = await import("@hobo-labs/sdk");
				if (bytes)
					return parseManifest(JSON.parse(new TextDecoder().decode(bytes)));
				const declared = sourceDeclaredBindle(build, await cd.sources.list());
				if (!declared) return undefined;
				const declaration = parseManifest(declared.declaration);
				sourceBound.set(declaration, declared.digest);
				return declaration;
			},
			async camp(campId: CampId) {
				const camp = await topology.camp(campId);
				if (!camp) return undefined;
				return {
					environment: camp.envType,
					config: camp.regions[0] ? { region: camp.regions[0] } : {},
				};
			},
		},
		gate: {
			// Contracts come from the declaration the gate is handed; without a
			// contract reader both sets are empty and can-deploy is vacuous.
			contracts: async () => ({ deployed: [], candidate: [] }),
			subject: async () => UNRESTRICTED_SUBJECT,
			...options.gate,
		},
	};
	// The Station's Rail decides provider approval for Placement (I5): the
	// active declared Rail's approvedProviders, else undefined (fail closed).
	// Accepted runner-host reports also reach Camp inventory as health.
	let runtimeArtifacts: ComposedContinuousDelivery["artifacts"];
	const applicationSources =
		options.applicationSources &&
		bindApplicationSources(options.applicationSources, {
			...base,
			http,
			credentials,
			trustPolicy: options.trustPolicy ?? {},
			artifacts: () => runtimeArtifacts,
		});
	const previewAuthority = options.previewAuthority;
	const previews =
		previewAuthority && !config.simulate
			? createRepositoryPreviews(
					{
						...base,
						credentials,
						eligible: (id, ctx) => cd.releases.isEligible(id, ctx),
						async stage(lease, ctx) {
							const staged = await stageReleaseApplication(
								{
									cd,
									ctx,
									...(options.applicationSources
										? { releaseRetention: options.applicationSources.retention }
										: undefined),
								},
								lease.releaseId,
								lease.memberKey,
							);
							return staged.ok ? staged.value : undefined;
						},
					},
					previewAuthority,
				)
			: undefined;
	const placementContext = async () =>
		options.gate?.subject
			? undefined
			: { stationId: config.stationId, subject: UNRESTRICTED_SUBJECT };
	const release =
		config.store.backend === "memory"
			? undefined
			: createCdReleaseAdmission({
					store: releases.store,
					tenant: config.tenant,
					station: config.stationId,
					now,
					desired: () => cd.desired,
					build: (id) => cd.build.get(id),
					declaration: host.planning.declaration,
					onStoreError: reportReleaseStoreError,
				});
	const factories = withRunnerHostHealthIngest(
		{
			...defaultCdFactories,
			...sourceAdapterFactories,
			...applicationSources?.factories,
			createDesiredState(deps) {
				const desired = defaultCdFactories.createDesiredState(deps);
				return release?.desired(desired) ?? desired;
			},
			createArtifactStore(config, deps) {
				runtimeArtifacts = defaultCdFactories.createArtifactStore(config, deps);
				return runtimeArtifacts;
			},
			createPipelineController: (deps) =>
				createPipelineController(
					fanoutCost ? { ...deps, placementContext } : deps,
				),
			createFailoverController: (deps) =>
				createFailoverController({ ...deps, placementContext }),
			createPlacementEngine: (deps) =>
				createPlacementEngine({
					...deps,
					approvedProviders: (stationId) =>
						railCatalog.approvedProviders(stationId),
				}),
			createPromotionService: (deps: PromotionServiceDeps) => {
				const runner = createHookRunner(deps);
				const service = createPromotionService({
					...deps,
					...yardTrails(
						{
							...deps,
							async serving(set) {
								const route = declared.routes?.get(set.campId);
								return !!route && yardServing(cd.scope, route, set, true);
							},
						},
						declared.routes,
						config.stationId,
						applicationFile,
						async ({ manifest }) =>
							manifest?.artifacts.some(
								(a) => a.name === `files/${BINDLE_DESCRIPTOR}`,
							)
								? (await readApplication(manifest, runtimeArtifacts)).spec
										.migrationId
								: undefined,
						enrollment?.authorize,
					),
					...(previews ? { previewHost: previews.host } : undefined),
					hooks: {
						async run(request, ctx) {
							return runner.run(
								{
									...request,
									hooks: request.hooks.filter(
										(hook) => hook.ref !== "relay:finalize-promotion",
									),
								},
								ctx,
							);
						},
					},
				});
				if (!declared.routes?.size) return service;
				return {
					...service,
					async promote(request, ctx) {
						const { pipeline, node, buildId, targets } = request;
						if (!pipeline || !node) return service.promote(request, ctx);
						const prior = await service.get(
							promotionIdFor(deps.tenant, request.idempotencyKey),
						);
						if (prior)
							return service.promote(
								prior.sourceCampId && request.sourceCampId === undefined
									? { ...request, sourceCampId: prior.sourceCampId as CampId }
									: request,
								ctx,
							);
						const target = targets.find((id) => declared.routes?.has(id));
						if (!target) return service.promote(request, ctx);
						const graph = await deps.pipelines.get(pipeline);
						const destination = graph?.nodes.find((n) => n.name === node);
						if (!graph || !destination?.fromNodes.length)
							return service.promote(request, ctx);
						const available = (
							await deps.pipelines.available({ pipeline, node })
						).find((a) => a.buildId === buildId);
						const upstream = graph.nodes.filter(
							(n) =>
								destination.fromNodes.includes(n.name) &&
								available?.via.includes(n.name),
						);
						if (!upstream.length && !request.sourceCampId)
							return service.promote(request, ctx);
						const candidates = [];
						let declaredCamps = 0;
						for (const parent of upstream) {
							const members = parent.placement
								? await deps.placed?.({ pipeline, node: parent.name })
								: parent.campIds;
							declaredCamps += members?.length ?? 0;
							for (const camp of catalogCamps) {
								if (
									members?.includes(camp.campId) &&
									declared.routes?.has(camp.campId) &&
									(!request.sourceCampId ||
										request.sourceCampId === camp.campId)
								)
									candidates.push({ campId: camp.campId, parent: parent.name });
							}
						}
						const [source] = candidates;
						if (
							!source ||
							candidates.length !== 1 ||
							(!request.sourceCampId &&
								(upstream.length !== 1 || declaredCamps !== 1)) ||
							!(await qualifiedYardCamp(deps, service, {
								...source,
								pipeline,
								buildId,
								soakMs: Number(destination.requiredSoakMs),
								now: ctx.now(),
							}))
						)
							return resolveRefusal(
								target,
								"yard-source-ambiguous",
								"The pipeline did not identify one qualified upstream Yard Camp.",
								"Select a Camp whose current Set has qualified and completed its soak.",
							);
						return service.promote(
							{ ...request, sourceCampId: source.campId },
							ctx,
						);
					},
				};
			},
		},
		options.onRunnerHostIngestError ?? reportRunnerHostIngestError,
	);
	const fanoutCost = options.fanoutCost ?? declared.fanoutCost;
	const adapters = defaultCdAdapters(host);
	let yardResolver: SetResolver | undefined;
	let escalations: Escalations | undefined;
	let page: OnCall["notify"] | undefined;
	const composeOnCall = onCall.value;
	let verifySuites: VerifyPort = unconfiguredSuites();
	const composed = composeContinuousDelivery({
		...(options.releaseContent
			? { releaseContent: options.releaseContent }
			: undefined),
		base,
		factories,
		adapters: {
			registrySources,
			...adapters,
			...applicationSources?.adapters,
			...(declared.actionExecutors?.length && {
				actions: () =>
					config.simulate
						? simulatedActions(declared.actionExecutors ?? [])
						: createHttpActionExecutor({
								executors: declared.actionExecutors ?? [],
								http,
								credentials,
								onUnanswered: reportUnansweredAction,
							}),
			}),
			gate: (scope) => {
				const gate = adapters.gate(scope);
				return release?.gate(gate) ?? gate;
			},
			...options.deliveryHooks,
			...(composeOnCall && {
				notify: (scope) => {
					const { telemetry } = scope;
					const composed = composeOnCall({
						telemetry,
						otherwise:
							options.deliveryHooks?.notify?.(scope) ??
							unroutedNotifications({ telemetry }),
					});
					escalations = composed.escalations;
					page = composed.notify;
					return composed.notify;
				},
			}),
			...(declared.routes?.size && {
				traffic: (scope) =>
					yardTrafficAdapter(
						scope,
						declared.routes,
						adapters.traffic?.(scope),
						enrollment?.authorize,
					),
			}),
			diagnostics: {
				...releaseDiagnostics,
				remediations: new Map([
					...releaseDiagnostics.remediations,
					...GITOPS_REMEDIATIONS,
				]),
			},
			resolver: (scope) => {
				const resolver = withYardResolution(
					withRunnerHostRealization(adapters.resolver(scope), scope.desired),
					scope,
					declared.routes,
					applicationFile,
					config.stationId,
					catalogs,
				);
				yardResolver = resolver;
				return release?.resolver(resolver) ?? resolver;
			},

			suites: (scope) => {
				verifySuites = createRunnerHostVerifySuite({
					desired: scope.desired,
					inventory: scope.inventory,
					otherwise: yardVerifySuite(
						scope,
						declared.routes,
						options.deliveryHooks?.suites?.(scope) ??
							adapters.suites?.(scope) ??
							unconfiguredSuites(),
					),
				});
				return verifySuites;
			},
			// Fan-out promotions read placed Camps from the recorded decision
			// and the aggregate gate from these authorities (compose/wire.ts).
			...(fanoutCost !== undefined
				? { fanoutCost: () => fanoutCost }
				: undefined),
		},
		http,
		engines: gitopsCamps.engines,
		verificationHttp: options.verificationHttp ?? http,
		...(options.probeHttp ? { probeHttp: options.probeHttp } : undefined),
		credentials,
		artifactRegistries: artifactRegistryVerifiers,
		artifactStore: artifactStoreConfig(config.artifacts, {
			credentials,
			http,
			now,
		}),
		trustPolicy: options.trustPolicy ?? {},
		signedReleases: {
			artifacts: Object.values(RUNNER_RELEASE_ARTIFACTS),
			policy: declared.trustPolicy ?? RUNNER_RELEASE_TRUST,
		},
		policyPack,
		topology,
		...(options.fleet !== undefined ? { fleet: options.fleet } : undefined),
		...(options.members !== undefined
			? { members: options.members }
			: undefined),
		railCatalog,
		...(publicOrigin === undefined ? undefined : { publicOrigin }),
		...(agentIssuer === undefined
			? undefined
			: { agentIssuer: agentIssuer.issuer }),
		readRailEvents: createJournalRailEventReader({ store }),
		...(options.readCiEvents
			? { readCiEvents: options.readCiEvents }
			: undefined),
		...(options.readCiArtifact
			? { readCiArtifact: options.readCiArtifact }
			: undefined),
		// Telemetry is opt-in (CD.md): without an OTLP endpoint nothing is
		// exported, rather than the sink's localhost default being retried.
		...(config.telemetryEndpoint
			? { telemetryEndpoint: config.telemetryEndpoint }
			: { telemetry: DISABLED_TELEMETRY }),
	});
	const cd = guardWatchApprovals(composed, releaseWatches);
	const ctx: CdContext = { tenant: config.tenant, principal, now };
	const conductor = (
		campIds: readonly CampId[],
		holderId = `hobo-cli:${process.pid}`,
	) => conductorFor(cd, { campIds, holderId });
	const publisher = (
		campIds: readonly CampId[],
		holderId = `hobo-cli:${process.pid}`,
	) =>
		cd.createReconciler({
			mode: ReconcilerMode.PUBLISHER,
			reconcilerId: `publisher:${holderId}` as ReconcilerId,
			campIds,
			holderId,
		});
	const publishes = (campId: CampId) => gitopsCamps.campIds.has(campId);
	const authority = options.hostedRelease;
	const retained = options.applicationSources?.retention;
	const hostedRelease =
		authority && !config.simulate
			? (plan: Parameters<typeof bindHostedRelease>[1]) =>
					bindHostedRelease(
						{ cd, ctx, store },
						plan,
						{ ...authority, credentials, http },
						(runtime, id, key) =>
							stageReleaseApplication(
								{
									...runtime,
									...(retained ? { releaseRetention: retained } : undefined),
								},
								id,
								key,
							),
					)
			: undefined;
	return {
		ok: true,
		value: Object.freeze({
			cd,
			async campConfig(campId: CampId) {
				const region = (await topology.camp(campId))?.regions[0];
				return region ? { region } : undefined;
			},
			...(escalations ? { escalations } : undefined),
			...(canaryTrials.length > 0 && {
				canaryTrials: canaryTrials.flatMap((trial) => {
					const route = declared.routes?.get(trial.camp);
					return route
						? [
								canaryTrialOptions(trial, {
									cd,
									principal: `hobo-serve-cd:${config.stationId}`,
									route,
									http,
									credentials,
								}),
							]
						: [];
				}),
			}),
			...(hostRefusal && { hostRefusal }),
			...(releaseWatches.length > 0 && {
				releaseWatches: releaseWatches.map((watch) =>
					releaseWatchOptions(watch, {
						cd,
						environment:
							declared.value.find(({ campId }) => campId === watch.camp)
								?.envType ?? "",
						http,
						credentials,
						page: page && { channel: onCallChannel(options.env), port: page },
					}),
				),
			}),
			...(enrollment &&
				yardResolver && {
					productionYard: {
						enrollment,
						resolver: yardResolver,
						suites: verifySuites,
						routes: declared.routes,
					},
				}),
			...(hostedRelease ? { hostedRelease } : undefined),
			...(previews ? { previewDelivery: previews.handle } : undefined),
			...(options.applicationSources && applicationSources
				? {
						releaseRetention: options.applicationSources.retention,
						adoptGitDirectory: (
							reference: Parameters<AdoptGitDirectory>[0],
							key: string,
						) => applicationSources.adoptDirectory(cd, ctx, reference, key),
					}
				: undefined),
			...(nativeHost && !config.simulate
				? {
						nativeRelease: bindNativeRelease(nativeRuntime(), nativeHost),
					}
				: undefined),
			...(options.publishedUpdates
				? {
						publishedUpdates: createPublishedUpdateAdapter(
							options.publishedUpdates,
							credentials,
							store,
							config.tenant,
						),
					}
				: undefined),
			config,
			...(publicOrigin === undefined ? undefined : { publicOrigin }),
			...(agentIssuer === undefined
				? undefined
				: {
						issuerKeyId: agentIssuer.issuer.activeKeyId,
						issuerReady: () => {
							try {
								return agentIssuer.issuer.kms.hasKey(
									agentIssuer.issuer.activeKeyId,
								);
							} catch {
								return false;
							}
						},
					}),
			ctx,
			store,
			conductor,
			publisher,
			publishes,
			host: {
				readYardTrail: (set, resource) => readYardTrail(base, set, resource),
				cd,
				governance: createCdGovernance({ cd, store, ctx }),
				ctx,
				cwd: options.cwd,
				simulated: config.simulate,
				pricesFanouts: fanoutCost !== undefined,
				conductor: (campIds) =>
					campIds.every(publishes) ? publisher(campIds) : conductor(campIds),
				runAgent: async ({ flags }) => {
					const kubeRealizer = kube?.value.realizer;
					const agentCamps = campsOf(flags);
					const onApplication =
						(applicationFile || options.machineAgent) &&
						agentCamps.length > 0 &&
						agentCamps.every((id) =>
							catalogCamps.some(
								(c) =>
									c.campId === id &&
									(c.provider === APPLICATION_PROVIDER ||
										declared.routes?.has(id)),
							),
						);
					const chosen =
						onApplication && !config.simulate
							? { ok: true as const, value: applications(cd.scope) }
							: await agentRealizer({
									simulate: config.simulate,
									env: options.env,
									cwd: options.cwd,
									now,
									campIds: campsOf(flags),
									simulated: createSimulatedRealizer,
									kube: kubeRealizer ? () => kubeRealizer(cd.scope) : undefined,
									runnerHost: options.runnerHost,
									sleep: options.sleep,
								});
					if (!chosen.ok) return chosen;
					const realizer = chosen.value;
					let machine: EnrolledMachine | undefined;
					if (!config.simulate && onApplication) {
						if (options.machineAgent)
							machine = { host: options.machineAgent, store: cd.artifacts };
						else if (applicationFile && !enrollment) {
							try {
								const member = await machineEnrollment(
									applicationFile,
									config.tenant,
									flags.reconciler?.trim() ?? "",
									agentCamps,
									catalogCamps,
									declared.routes,
								);
								if (member)
									machine = { enrollment: member, store: cd.artifacts };
							} catch {
								return refusal(
									"catalog-binding-invalid",
									"Enrolled machine unavailable.",
									"Check the private assignment, managed Camp and registered Yard.",
								);
							}
						}
					}
					return runAgentProcess({
						...(machine ? { machine } : undefined),
						flags,
						cwd: options.cwd,
						realizer,
						store,
						tenant: config.tenant,
						now,
						http,
						env: options.env,
					});
				},
			},
			...(opened?.maintain !== undefined
				? { maintainJournal: opened.maintain }
				: undefined),
			close: async () => {
				try {
					agentIssuer?.close();
					releases.close();
				} finally {
					await closeCdStore(opened);
				}
			},
		}),
	};
}

async function closeCdStore(
	opened: Awaited<ReturnType<CdStoreOpener>> | undefined,
): Promise<void> {
	try {
		await opened?.close();
	} catch {
		throw new Error("CD journal cleanup failed");
	}
}

function simulatedActions(
	executors: readonly ActionEndpointRecord[],
): ActionExecutor {
	return {
		supports: async ({ action }) =>
			executors.some(({ actions }) => actions.includes(action)),
		execute: async () => ({ ok: true, value: { status: "succeeded" } }),
	};
}

const reportUnansweredAction: Parameters<
	typeof createHttpActionExecutor
>[0]["onUnanswered"] = ({ action, idempotencyKey, reason }) => {
	process.stderr.write(
		`${JSON.stringify({
			level: "warn",
			event: "hobo_cd_action_unanswered",
			action,
			idempotencyKey,
			code: reason.code,
			message: reason.message,
			remediation: reason.remediation,
		})}\n`,
	);
};

/** A failed health ingest leaves readiness stale: say so on stderr. */
function reportRunnerHostIngestError(error: Error): void {
	process.stderr.write(
		`${JSON.stringify({
			level: "warn",
			event: "hobo_cd_runner_host_ingest_failed",
			message: error.message,
		})}\n`,
	);
}

function reportReleaseStoreError(error: Error): void {
	process.stderr.write(
		`${JSON.stringify({
			level: "warn",
			event: "hobo_cd_release_store_failed",
			message: error.message,
		})}\n`,
	);
}

function emptyRegistry(): PlannerRegistry {
	// No providers: Matching finds no offering and the planning adapter
	// refuses with a typed reason, never an invented provider.
	return createRegistryFromProviders([]);
}

/**
 * `--feed` names the Station's delivery feed (`https://station/v1/cd/`, as
 * the usage and the runner fleet's agent.env document it); the agent
 * transport takes the Station origin and adds `/v1/cd/` itself. Any other
 * path is passed through for the transport to refuse.
 */
export function stationOriginOf(feedUrl: string): string {
	try {
		const url = new URL(feedUrl);
		if (
			(url.pathname === "/v1/cd/" || url.pathname === "/v1/cd") &&
			!url.search &&
			!url.hash
		)
			return url.origin;
	} catch {
		// Unparsable: the transport refuses it with its own reason.
	}
	return feedUrl;
}

/**
 * Planner offerings of the declared publication Camps: each catalogued
 * provider offers exactly its one resolver product as a port, so a
 * declaration resource `{ type: "data.v1", port: "hobo:<productId>" }`
 * matches only a Camp that provider realizes. Nothing else is offered.
 */
export function catalogPlannerProviders(
	camps: readonly CampTopology[],
	routes?: ReadonlyMap<string, YardRoute>,
): RegistrableProvider[] {
	const offered = {
		unit: "publication",
		realizedBy: "catalog resolver realizer",
	};
	return portPlannerProviders(camps, (camp) => {
		if (camp.provider === APPLICATION_PROVIDER || routes?.has(camp.campId))
			return { ...offered, id: APPLICATION_PROVIDER, port: APPLICATION_PORT };
		const id = catalogRealizedProvider(camp.provider);
		return id && { ...offered, id, port: CATALOG_REALIZED_PRODUCTS[id] };
	});
}

/**
 * Planner offerings of the declared runner host Camps (`hobo-ci-runners/<host>`):
 * each Camp provider offers exactly the runner-host product as a port, so the
 * runner fleet's declared resource (`{ type: "data.v1", port:
 * "hobo:hobo-ci.runner-host/v1" }`, `runnerFleetDeclaration`) matches only a
 * runner host's offering, and the plan row carries the product id the
 * runner-host realizer acts on. Nothing else is offered.
 */
export function runnerHostPlannerProviders(
	camps: readonly CampTopology[],
): RegistrableProvider[] {
	return portPlannerProviders(camps, (camp) =>
		runnerHostIdForCamp(camp.campId) === undefined
			? undefined
			: {
					id: camp.provider,
					port: RUNNER_HOST_PRODUCT_ID,
					unit: "runner-host",
					realizedBy: "runner-host realizer (hobo cd agent run)",
					pinsProduct: true,
				},
	);
}

export function sourceDeclaredBindle(
	build: BuildRecord,
	sources: readonly BuildSourceRecord[],
):
	| Readonly<{ declaration: CdJsonObject; digest: `sha256:${string}` }>
	| undefined {
	const manifest = build.manifest;
	if (!manifest || manifest.bindle !== RUNNER_FLEET_BINDLE) return undefined;
	if (build.origin !== BuildOrigin.SOURCE_DISCOVERY) return undefined;
	const source = sources.find((entry) => entry.name === build.sourceName);
	if (!source || source.bindle !== manifest.bindle) return undefined;
	const digest = definitionDigest(source);
	if (digest !== manifest.declarationHash || !isSha256(digest))
		return undefined;
	return { declaration: { ...runnerFleetDeclaration() }, digest };
}

const isSha256 = (value: string): value is `sha256:${string}` =>
	/^sha256:[0-9a-f]{64}$/u.test(value);

function resolveRefusal(
	campId: CampId,
	code: string,
	message: string,
	remediation: string,
) {
	return {
		ok: false as const,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message,
				remediation,
				subject: campId,
			}),
		],
	};
}

async function qualifiedYardCamp(
	deps: PromotionServiceDeps,
	service: PromotionService,
	source: Readonly<{
		campId: CampId;
		pipeline: string;
		parent: string;
		buildId: BuildId;
		soakMs: number;
		now: number;
	}>,
) {
	const { campId, pipeline, parent, buildId, soakMs, now } = source;
	const set = await deps.desired.current(campId);
	if (
		!set ||
		set.buildId !== buildId ||
		!Number.isSafeInteger(soakMs) ||
		soakMs < 0
	)
		return false;
	const qualifications = (await deps.build.qualifications(buildId)).filter(
		(q) =>
			q.buildId === buildId &&
			q.campId === campId &&
			q.pipeline === pipeline &&
			q.node === parent &&
			q.verificationId &&
			Date.parse(q.qualifiedAt) <= now,
	);
	if (!qualifications.length) return false;
	for (const record of await service.list({ campId })) {
		if (
			record.pipeline !== pipeline ||
			record.node !== parent ||
			record.buildId !== buildId
		)
			continue;
		const events = [];
		for await (const event of deps.store.read(
			CD_STREAMS.promotion(record.promotionId),
		)) {
			if (event.tenant !== deps.tenant) return false;
			events.push(event);
		}
		const progress = foldPromotion(record.promotionId, events)?.camps.get(
			campId,
		);
		if (progress?.steps.get(STEP.applied)?.handle !== set.setId) continue;
		const verification = progress.steps.get(STEP.qualified)?.handle;
		return (
			progress.terminal === "promoted" &&
			progress.promotedAtMs !== undefined &&
			progress.promotedAtMs > 0 &&
			progress.promotedAtMs + soakMs <= now &&
			qualifications.some((q) => q.verificationId === verification)
		);
	}
	return false;
}

function promotionSource(
	input: Parameters<SetResolver["resolve"]>[0],
	desired: DesiredStateReader,
) {
	return input.sourceCampId && input.sourceCampId !== input.campId
		? desired.current(input.sourceCampId)
		: undefined;
}

async function replan(
	input: Parameters<SetResolver["resolve"]>[0],
	desired: DesiredStateReader,
	resolved: ResolvedDeploymentSet,
	delta: DeltaRecord,
	source: SetRecord | undefined,
) {
	const base = input.base ?? (await desired.current(input.campId));
	const before = base ? await desired.resolved(base) : undefined;
	const sourceResolved: ResolvedDeploymentSet | undefined = source
		? await desired.resolved(source)
		: undefined;
	return {
		ok: true as const,
		value: {
			resolved,
			delta: create(DeltaRecordSchema, {
				...delta,
				deltaId: deltaIdFor({
					campId: input.campId,
					buildId: input.build.buildId,
					intent: input.intent,
					baseSetId: base?.setId ?? "",
					contentHash: resolved.contentHash,
				}),
				changes: diffResolvedSets(before, resolved),
				infrastructureDiff: sourceResolved
					? diffResolvedSets(sourceResolved, resolved)
					: delta.infrastructureDiff,
			}),
		},
	};
}

function withYardResolution(
	inner: SetResolver,
	scope: ComposedContinuousDelivery["scope"],
	routes: ReadonlyMap<string, YardRoute> | undefined,
	file: string | undefined,
	station: string,
	catalogs: YardCatalogs,
): SetResolver {
	if (!routes?.size) return inner;
	return {
		...inner,
		async resolve(input, ctx) {
			const route = routes.get(input.campId);
			if (!route || input.intent === "down" || input.intent === "depart")
				return inner.resolve(input, ctx);
			const base = input.base ?? (await scope.desired.current(input.campId));
			const before = base ? await scope.desired.resolved(base) : undefined;
			const outcome = await catalogs.withApplication(before, () =>
				inner.resolve(base ? { ...input, base } : input, ctx),
			);
			if (!outcome.ok) return outcome;
			try {
				const planned = outcome.value.resolved;
				const [resource] = planned.plan.resources;
				const manifest = input.build.manifest;
				if (
					!file ||
					!manifest ||
					!resource ||
					planned.plan.resources.length !== 1 ||
					resource.name !== "application" ||
					resource.provider !== APPLICATION_PROVIDER ||
					planned.tenant !== ctx.tenant ||
					planned.campId !== input.campId
				)
					throw new Error("Missing Yard application.");
				const grant = await applicationGrant(
					file,
					ctx.tenant,
					input.campId,
					input.build.buildId,
				);
				if (grant.delivery.type !== "yard" || grant.bindle !== manifest.bindle)
					throw new Error("Invalid Yard target.");
				const app = await readApplication(manifest, scope.artifacts);
				const services = applicationServices(app);
				if (
					grant.delivery.products &&
					grant.delivery.products.length !== services.length
				)
					throw new Error("Grant service count mismatch.");
				if (
					route.traffic &&
					!services.some(
						(s) => (s.resource ?? "application") === route.traffic?.resource,
					)
				)
					throw new Error("Missing traffic service.");
				const source = await promotionSource(input, scope.desired);
				if (
					input.sourceCampId &&
					input.sourceCampId !== input.campId &&
					!source
				)
					throw new Error("Unknown source Camp.");
				const sourceRoute = input.sourceCampId
					? routes.get(input.sourceCampId)
					: undefined;
				if (
					source &&
					(!sourceRoute || !route.members.includes(sourceRoute.yard))
				)
					throw new Error("The source must be a member of the same Junction.");
				const sourceGrant = source
					? await applicationGrant(
							file,
							ctx.tenant,
							source.campId,
							input.build.buildId,
						)
					: undefined;
				if (
					sourceGrant &&
					(sourceGrant.bindle !== manifest.bindle ||
						sourceGrant.delivery.type !== "yard" ||
						(sourceGrant.delivery.products &&
							sourceGrant.delivery.products.length !== services.length))
				)
					throw new Error("Invalid Yard source grant.");
				const origin = input.restores
					? yardMigrationOrigin(await scope.desired.resolved(input.restores))
					: { sourceCampId: input.sourceCampId, sourceSetId: source?.setId };
				const migration = yardMigrationPin({
					routes,
					station,
					tenant: ctx.tenant,
					campId: input.campId,
					...origin,
					migrationId: app.spec.migrationId,
					build: input.build,
				});
				const resources = [];
				const matches = [];
				for (const service of services) {
					const name = service.resource ?? "application";
					const { pin } = await resolveYardBinding(
						grant.delivery,
						route,
						station,
						service,
						input.build.buildId,
						ctx.tenant,
						input.campId,
						ctx.now(),
					);
					const from =
						source && input.sourceCampId
							? await yardSource(scope.desired, input.sourceCampId, source, pin)
							: undefined;
					if (from && sourceRoute) {
						if (sourceGrant?.delivery.type !== "yard")
							throw new Error("Missing source grant.");
						const current = await resolveYardBinding(
							sourceGrant.delivery,
							sourceRoute,
							station,
							service,
							input.build.buildId,
							ctx.tenant,
							from.camp,
							ctx.now(),
						);
						if (
							current.pin.configurationDigest !== from.configurationDigest ||
							current.pin.binding !== from.binding
						)
							throw new Error("The source binding changed.");
					}

					resources.push({
						...resource,
						name,
						deps: service.spec.dependsOn ?? [],
						provider: pin.provider,
						productId: pin.productId,
						...(pin.selection?.region && { region: pin.selection.region }),
						realizationParameters: {
							yardBinding: pin,
							...(from && { yardSource: from }),
							...(resources.length === 0 && migration),
						},
					});
					matches.push({
						resource: name,
						port: resource.port,
						providerId: pin.provider,
						rationale: pin.binding,
					});
				}
				const refused = await catalogs.yardRefusals(
					{
						tenant: ctx.tenant,
						actor: ctx.principal,
						deploymentId: manifest.bindle,
					},
					suppliedBy(before?.matches ?? []),
					suppliedBy(matches),
				);
				if (refused.length > 0)
					return resolveRefusal(
						input.campId,
						PLANNING_REASON.providerRefused,
						refused.join(" "),
						"Ask an owner of the organization to change its catalog, or route the Camp to another Yard.",
					);
				checkYardCapacity(
					resources.map((r) => r.realizationParameters.yardBinding),
				);
				const resolved = createResolvedDeploymentSet({
					tenant: planned.tenant,
					environment: planned.environment,
					campId: planned.campId,
					plan: {
						...planned.plan,
						resources,
						dependencyOrder: resources.map((r) => r.name),
					},
					matches,
					gatekeeper: planned.gatekeeper,
					secretRefs: planned.secretRefs,
					progressive: planned.progressive,
				});
				return await replan(
					input,
					scope.desired,
					resolved,
					outcome.value.delta,
					source,
				);
			} catch {
				return resolveRefusal(
					input.campId,
					"yard-binding-unresolved",
					"The application does not resolve to an authorized Yard binding.",
					"Check the source Set, connected Yards, prebuilt product and per-Camp grant.",
				);
			}
		},
	};
}

export function withRunnerHostRealization(
	inner: SetResolver,
	desired: DesiredStateReader,
): SetResolver {
	const resolver: SetResolver = {
		...inner,
		async resolve(input, ctx) {
			const outcome = await inner.resolve(input, ctx);
			if (!outcome.ok) return outcome;
			if (input.intent === "down" || input.intent === "depart") return outcome;
			const planned = outcome.value.resolved;
			if (
				!planned.plan.resources.some(
					(resource) => resource.productId === RUNNER_HOST_PRODUCT_ID,
				)
			)
				return outcome;
			if (runnerHostIdForCamp(input.campId) === undefined)
				return resolveRefusal(
					input.campId,
					"runner-host-camp-unbound",
					`Camp ${input.campId} is not a runner host, but its Set resolved a ${RUNNER_HOST_PRODUCT_ID} row`,
					"Promote the runner fleet's builds only to its Camps (hobo-ci-runners/<host id>).",
				);
			const parameters = runnerHostRealizationParameters(
				input.build.manifest?.artifacts ?? [],
			);
			if (!parameters)
				return resolveRefusal(
					input.campId,
					"runner-host-image-unresolved",
					`Build ${input.build.buildId} carries no hobo-ci-worker image pinned by @sha256 digest`,
					"Promote builds from the runner fleet's source (hobo-ci-runner-image), whose image artifact is pinned by its manifest digest.",
				);
			const resolved = createResolvedDeploymentSet({
				tenant: planned.tenant,
				environment: planned.environment,
				campId: planned.campId,
				plan: {
					...planned.plan,
					resources: planned.plan.resources.map((resource) =>
						resource.productId === RUNNER_HOST_PRODUCT_ID
							? { ...resource, realizationParameters: { ...parameters } }
							: resource,
					),
				},
				matches: planned.matches,
				gatekeeper: planned.gatekeeper,
				secretRefs: planned.secretRefs,
				...(planned.progressive !== undefined
					? { progressive: planned.progressive }
					: undefined),
			});
			return replan(
				input,
				desired,
				resolved,
				outcome.value.delta,
				await promotionSource(input, desired),
			);
		},
	};
	return Object.freeze(resolver);
}

/** A thrown resolver refusal (or any failure) as a typed code and message. */
function refusalOf(
	error: Error,
	ctx?: Readonly<{ campId: string; credentialRef: string }>,
) {
	const refused = releaseBuildRefusalOf(error);
	const code =
		error instanceof ResolverError || error instanceof CatalogRealizerError
			? error.code
			: refused.code;
	if (refused.structured) {
		return {
			code,
			message: error.message,
			structured: refused.structured,
		};
	}
	if (error instanceof GithubPagesRefusal && ctx) {
		const structured = releaseBuildStructuredFromFields({
			credentialRef: ctx.credentialRef,
			requestedScope: error.httpStatus ?? `cd-realize:${ctx.campId}`,
			detailKind: error.reason,
		});
		if (structured) {
			return { code, message: error.message, structured };
		}
	}
	if (error instanceof OciRegistryRefusal && ctx) {
		const realizeScope = `cd-realize:${ctx.campId}`;
		const structured = releaseBuildStructuredFromFields({
			credentialRef: ctx.credentialRef,
			requestedScope: ociStructuredScopePayload(
				error.reason,
				error.scopePayload,
				realizeScope,
			),
			detailKind: error.reason,
		});
		if (structured) {
			return { code, message: error.message, structured };
		}
	}
	return { code, message: error.message };
}

function realizerReason(
	code: string,
	message: string,
	remediation: string,
	structured?: ReasonStructuredDetail,
) {
	if (structured) {
		return create(ReasonRecordSchema, {
			code,
			message,
			remediation,
			structured,
		});
	}
	return create(ReasonRecordSchema, {
		code,
		message,
		remediation,
	});
}

type CampLoss = Readonly<{
	status: ReconcileStatus.BLOCKED | ReconcileStatus.CONVERGING;
	code: string;
	message: string;
}>;

type FencedStore = Pick<DurableEventStore, "getStreamHead"> & {
	loadStreamHead?(streamId: string): Promise<StreamHead | undefined>;
};

async function campLost(
	store: FencedStore | undefined,
	input: Pick<RealizeInput, "campId" | "fence" | "signal">,
): Promise<CampLoss | undefined> {
	const { aborted, reason } = input.signal;
	if (aborted && !(reason instanceof Error && reason.name === "TimeoutError"))
		return {
			status: ReconcileStatus.CONVERGING,
			code: "reconcile-cancelled",
			message: "The host stopped or lost the Camp during this change.",
		};
	if (!store) return undefined;
	const stream = CD_STREAMS.campStatus(input.campId);
	try {
		const head = store.loadStreamHead
			? await store.loadStreamHead(stream)
			: store.getStreamHead?.(stream);
		return head !== undefined && head.ownerEpoch > input.fence
			? {
					status: ReconcileStatus.BLOCKED,
					code: "stale-fence",
					message: "Another host took over the Camp during this change.",
				}
			: undefined;
	} catch {
		return {
			status: ReconcileStatus.CONVERGING,
			code: "store-unavailable",
			message: "The Camp's lease could not be checked before a write.",
		};
	}
}

const CATALOG_RESOURCE_KIND = "catalog-resolver";

async function recordedPhysicalIds(
	store: Pick<DurableEventStore, "read"> | undefined,
	campId: CampId,
	tenant: string,
): Promise<readonly string[]> {
	if (!store) return [];
	const ids: string[] = [];
	let fence = 0n;
	for await (const event of store.read(CD_STREAMS.campStatus(campId))) {
		if (event.tenant !== tenant) continue;
		const observation = foldCampStatus([event]);
		if (observation?.campId !== campId) continue;
		const token = BigInt(observation.fenceToken);
		if (token < fence) continue;
		fence = token;
		if (event.type !== CD_EVENTS.StatusObserved) continue;
		for (const row of observation.resources)
			if (
				row.kind === CATALOG_RESOURCE_KIND &&
				row.resource !== "" &&
				row.healthy &&
				row.physicalId !== ""
			)
				ids.push(row.physicalId);
	}
	return ids;
}

export function createCatalogResolverRealizer(
	deps: Readonly<{
		store?: DurableEventStore;
		topology: TopologyReader;
		build: (id: BuildId) => Promise<BuildRecord | undefined>;
		artifacts: { get(digest: string): Promise<Uint8Array | undefined> };
		http: HttpTransport;
		credentials: CredentialResolver;
		now: () => number;
	}>,
): Realizer {
	async function bindingOf(
		input: RealizeInput,
		ctx: CdContext,
		holdCamp: () => Promise<void>,
	): Promise<
		| Readonly<{
				binding: CatalogCampBinding;
				build: CatalogBuild;
		  }>
		| readonly ReasonRecord[]
	> {
		const camp = await deps.topology.camp(input.campId);
		if (
			input.resolved.plan?.resources.some(
				(resource) => resource.realizationParameters?.yardBinding !== undefined,
			)
		)
			return [
				realizerReason(
					"catalog-binding-invalid",
					"A registered Yard is required for this Set.",
					"Restore the approved Station and Yard registration.",
				),
			];
		if (!camp)
			return [
				realizerReason(
					"catalog-camp-unknown",
					`Camp ${input.campId} is not declared`,
					"Declare the Camp in the topology (--yard, HOBO_CD_TOPOLOGY).",
				),
			];
		const journal =
			deps.store && catalogRealizedProvider(camp.provider) === "netlify"
				? createDurableHostingMutationJournal({
						store: deps.store,
						tenantId: ctx.tenant,
						actor: ctx.principal,
						fenceToken: input.fence,
						nowMs: deps.now,
					})
				: undefined;
		const binding = catalogCampBinding(camp, {
			...(journal && {
				mutationJournal: {
					...journal,
					claim: async (mutation) => {
						await holdCamp();
						return journal.claim(mutation);
					},
				},
			}),
			artifacts: {
				get: (digest) => deps.artifacts.get(digest as `sha256:${string}`),
			},
			resolveCredential: (ref) =>
				deps.credentials.resolve(ref, `cd-realize:${input.campId}`),
		});
		if (!binding)
			return [
				realizerReason(
					"compose-realizer-missing",
					`Camp ${input.campId} (provider ${camp.provider}) has no catalog resolver realizer`,
					"Declare the Camp on @hobo/cloud-npm, @hobo/cloud-oci-registry, @hobo/cloud-netlify or @hobo/cloud-github, or compose another conductor realizer.",
				),
			];
		const record = await deps.build(input.desired.buildId as BuildId);
		if (!record?.manifest)
			return [
				realizerReason(
					"catalog-build-missing",
					`Build ${input.desired.buildId} of Set ${input.desired.setId} is not recorded`,
					"Record the build before promoting it.",
				),
			];
		return {
			binding,
			build: {
				buildId: record.buildId,
				labels: { ...record.manifest.labels },
				artifacts: record.manifest.artifacts.map((artifact) => ({
					name: artifact.name,
					kind: ArtifactKind[artifact.kind] ?? "",
					digest: artifact.digest,
					coordinate: artifact.coordinate,
				})),
			},
		};
	}

	function observation(
		input: RealizeInput,
		status: ReconcileStatus,
		reasons: readonly ReasonRecord[],
		resources: readonly Readonly<{
			resource: string;
			physicalId: string;
			healthy: boolean;
		}>[] = [],
	): ReconcileObservationRecord {
		return create(ReconcileObservationRecordSchema, {
			campId: input.campId,
			setId: input.desired.setId,
			reconcilerId: input.reconcilerId,
			fenceToken: String(input.fence),
			status,
			reasons: [...reasons],
			observedAt: new Date(deps.now()).toISOString(),
			resources: resources.map((r) =>
				create(ResourceObservationSchema, {
					...r,
					kind: CATALOG_RESOURCE_KIND,
				}),
			),
		});
	}

	// Per Camp, what a binding remembers across passes (acknowledged uploads).
	const memories = new Map<string, Set<string>>();

	async function pass(
		input: RealizeInput,
		asked: "converge" | "observe",
		ctx: CdContext,
	): Promise<ReconcileObservationRecord> {
		let lost: CampLoss | undefined;
		const holdCamp = async () => {
			if (asked !== "converge") return;
			lost ??= await campLost(deps.store, input);
			if (lost) throw new Error(lost.message);
		};
		let bound: Awaited<ReturnType<typeof bindingOf>>;
		try {
			bound = await bindingOf(input, ctx, holdCamp);
		} catch (error) {
			return blocked(
				input,
				refusalOf(error instanceof Error ? error : new Error(String(error))),
			);
		}
		if (!("binding" in bound))
			return observation(input, ReconcileStatus.BLOCKED, bound);
		const { binding, build } = bound;
		// An observe-mode Camp never writes, whatever the pass asks.
		const mode = binding.mode === "observe" ? "observe" : asked;
		let memory = memories.get(input.campId);
		if (!memory) {
			memory = new Set<string>();
			memories.set(input.campId, memory);
		}
		const provider = binding.transport?.(deps.http, memory) ?? deps.http;
		const guarded: HttpTransport = async (request) => {
			const read = request.method === "GET" || request.method === "HEAD";
			const journaled =
				binding.providerId === "netlify" && request.method === "POST";
			if (!read && !journaled) await holdCamp();
			return provider(request);
		};
		const http = isLatin1Transport(provider)
			? declareLatin1Transport(guarded)
			: guarded;
		const resources: {
			resource: string;
			physicalId: string;
			healthy: boolean;
		}[] = [];
		try {
			const requests = binding.requests(build);
			if (requests.length === 0)
				return observation(input, ReconcileStatus.BLOCKED, [
					realizerReason(
						"catalog-build-empty",
						`Build ${build.buildId} has no artifact ${binding.providerId} realizes`,
						"Record the artifacts this Camp publishes in the build.",
					),
				]);
			const resolver = binding.registry.get(binding.productId);
			if (!resolver)
				throw new ResolverError(
					"RESOLVER_PRODUCT_UNSUPPORTED",
					`${binding.providerId} registry has no ${binding.productId} resolver`,
				);
			const recorded = binding.recordedIdPrefix
				? await recordedPhysicalIds(deps.store, input.campId, ctx.tenant)
				: [];
			let pending = false;
			for (const original of requests) {
				await holdCamp();
				const prepared = await binding.materialize?.(original);
				const wanted = prepared?.request ?? original;
				const prefix = binding.recordedIdPrefix?.(wanted);
				const physicalId =
					prefix === undefined
						? undefined
						: recorded.filter((id) => id.startsWith(prefix)).at(-1);
				const request = parseResolveRequest({
					...wanted,
					ref: {
						...wanted.ref,
						...(physicalId === undefined ? undefined : { physicalId }),
					},
					...(binding.mode === "converge" && {
						owner: deploymentOwner(ctx.tenant, input.campId),
					}),
				});
				const outcome =
					mode === "converge"
						? await resolver.reconcile(request, http)
						: await resolver.read?.(request, http);
				// Ready only as the resolver observed it: every realized product
				// reports `outputs.ready` from its own read (digest and every tag,
				// dist-tag, or the published tree and its build).
				const ready = outcome?.outputs.ready === true;
				if (
					prepared &&
					ready &&
					outcome?.outputs.artifactDigest !== prepared.expectedDigest
				)
					throw new ResolverError(
						"RESOLVER_OUTPUT_UNPARSEABLE",
						"The hosted preview differs from the static package bytes.",
					);
				if (!ready) pending = true;
				resources.push({
					resource: request.ref.logicalId,
					physicalId:
						outcome !== undefined &&
						!outcome.unproven &&
						(mode === "converge" ||
							outcome.physicalId === request.ref.physicalId)
							? outcome.physicalId
							: "",
					healthy: ready,
				});
			}
			if (lost) return stopped(input, lost, resources);
			return pending
				? observation(input, ReconcileStatus.CONVERGING, [], resources)
				: observation(input, ReconcileStatus.CONVERGED, [], resources);
		} catch (error) {
			if (lost) return stopped(input, lost, resources);
			return blocked(
				input,
				refusalOf(error instanceof Error ? error : new Error(String(error)), {
					campId: input.campId,
					credentialRef: binding.credentialRef,
				}),
				resources,
			);
		}
	}

	function stopped(
		input: RealizeInput,
		{ status, code, message }: CampLoss,
		resources: Parameters<typeof observation>[3],
	): ReconcileObservationRecord {
		return observation(
			input,
			status,
			[
				realizerReason(
					code,
					message,
					"The host that holds the Camp finishes it.",
				),
			],
			resources,
		);
	}

	function blocked(
		input: RealizeInput,
		refusal: Readonly<{
			code: string;
			message: string;
			structured?: ReasonStructuredDetail;
		}>,
		resources: Parameters<typeof observation>[3] = [],
	): ReconcileObservationRecord {
		return observation(
			input,
			ReconcileStatus.BLOCKED,
			[
				realizerReason(
					refusal.code,
					refusal.message,
					"Fix the cause the resolver names; the next pass re-observes and is idempotent.",
					refusal.structured,
				),
			],
			resources,
		);
	}

	return Object.freeze({
		converge: (input: RealizeInput, ctx: CdContext) =>
			pass(input, "converge", ctx),
		observe: (input: RealizeInput, ctx: CdContext) =>
			pass(input, "observe", ctx),
	} satisfies Realizer);
}

export function agentReconciler(
	input: Readonly<{
		feedUrl: string;
		reconcilerId: string;
		privateJwk: CdJsonObject;
		svid: string;
		credential?: () => Promise<string>;
		campIds: readonly CampId[];
		realizer: Realizer;
		machine?: EnrolledMachine;
		store: DurableEventStore;
		tenant: string;
		now: () => number;
		http?: HttpTransport;
		telemetryEndpoint?: string;
	}>,
): CampReconciler {
	const http =
		input.http ?? createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
	// SAFETY: an enrolled reconciler id (the feed verifies it on every request).
	const reconcilerId = input.reconcilerId as ReconcilerId;
	const transport = createHttpTransport({
		baseUrl: stationOriginOf(input.feedUrl),
		http,
		reconcilerId,
		privateJwk: input.privateJwk,
		svid: input.svid,
		credential: input.credential,
		now: input.now,
	});
	const machine = input.machine;
	const member =
		machine &&
		("enrollment" in machine
			? bindMachineEnrollment(machine.enrollment, transport)
			: { host: machine.host, transport });
	const reconciler = defaultCdFactories.createCampReconciler({
		diagnostics: releaseDiagnostics,
		store: input.store,
		tenant: input.tenant,
		now: input.now,
		reconcilerId,
		mode: ReconcilerMode.AGENT,
		campIds: input.campIds,
		holderId: `agent:${input.reconcilerId}`,
		transport: member?.transport ?? transport,
		realizer:
			member && machine
				? machineAgentRealizer(member.host, transport, machine.store)
				: input.realizer,
		drift: createDriftPolicy(),
		telemetry: input.telemetryEndpoint
			? defaultCdFactories.createTelemetrySink({
					http,
					endpoint: input.telemetryEndpoint,
				})
			: DISABLED_TELEMETRY,
	});
	if (!machine || !("enrollment" in machine)) return reconciler;
	return Object.freeze({
		...reconciler,
		run: (signal: AbortSignal) =>
			runMachineMember(reconciler, machine.enrollment, input.now, signal),
	});
}

export async function cdYardDeployment(
	runtime: CdRuntime,
): Promise<Extract<YardDeployment, { kind: "cd" }>> {
	const { parseBuildManifest, writeBuildManifest } = await import(
		"@hobo/cd-core/builds"
	);
	return Object.freeze({
		kind: "cd",
		cd: {
			build: runtime.cd.build,
			artifacts: runtime.cd.artifacts,
			desired: runtime.cd.desired,
			promotions: runtime.cd.promotions,
			createReconciler: runtime.cd.createReconciler,
		},
		buildManifest: {
			write: writeBuildManifest,
			parse: (bytes: Uint8Array) => parseBuildManifest(bytes),
		},
		campConfig: runtime.campConfig,
		telemetry: runtime.cd.sink,
		now: runtime.ctx.now,
	});
}

export const CD_KUBE_FLEET_ENV = "HOBO_CD_KUBE_FLEET";

/**
 * When HOBO_CD_KUBE_FLEET names a JSON file, wire `@hobo/cd-kube-fleet`
 * (D26): `{ "ocm": OcmRealizerRecord } | { "karmada": KarmadaRealizerRecord }`
 * as the conductor realizer, plus an optional `clusterProfiles`
 * ClusterProfileImportRecord imported as OBSERVE_ONLY Camps. Fleet managers
 * are transports and inventory, never schedulers.
 */
async function openKubeFleet(
	input: Readonly<{
		env: Readonly<Record<string, string | undefined>>;
		cwd: string;
		http: HttpTransport;
		credentials: CredentialResolver;
		now: () => number;
	}>,
): Promise<
	| Outcome<
			Readonly<{
				realizer?: (scope: ComposedContinuousDelivery["scope"]) => Realizer;
				topology?: TopologyReader;
			}>
	  >
	| undefined
> {
	const file = input.env[CD_KUBE_FLEET_ENV]?.trim();
	if (!file) return undefined;
	try {
		const { readFile } = await import("node:fs/promises");
		const { resolve } = await import("node:path");
		const parsed: unknown = JSON.parse(
			await readFile(resolve(input.cwd, file), "utf8"),
		);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			throw new Error(`${file} must hold a JSON object`);
		// SAFETY: a JSON object, parsed member by member by @hobo/cd-kube-fleet below.
		const config = parsed as Record<string, CdJsonObject | undefined>;
		const fleet = await import("@hobo/cd-kube-fleet");
		const deps = { http: input.http, credentials: input.credentials };
		let realizer:
			| ((scope: ComposedContinuousDelivery["scope"]) => Realizer)
			| undefined;
		if (config.ocm && config.karmada)
			throw new Error("configure exactly one of ocm or karmada per Station");
		if (config.ocm) {
			const parsedConfig = fleet.parseOcmRealizerConfig(config.ocm);
			realizer = (scope) =>
				fleet.ocmRealizer({
					...deps,
					config: parsedConfig,
					telemetry: scope.telemetry,
					observeFields: (campId: CampId) =>
						scope.posture.observeFields(campId),
				});
		} else if (config.karmada) {
			const parsedConfig = fleet.parseKarmadaRealizerConfig(config.karmada);
			realizer = (scope) =>
				fleet.karmadaRealizer({
					...deps,
					config: parsedConfig,
					telemetry: scope.telemetry,
					observeFields: (campId: CampId) =>
						scope.posture.observeFields(campId),
				});
		}
		let topology: TopologyReader | undefined;
		if (config.clusterProfiles) {
			const inventory = fleet.clusterProfileInventory({
				...deps,
				config: fleet.parseClusterProfileImport(config.clusterProfiles),
				now: input.now,
			});
			await inventory.list();
			topology = inventory.topology();
		}
		return {
			ok: true,
			value: {
				...(realizer ? { realizer } : undefined),
				...(topology ? { topology } : undefined),
			},
		};
	} catch {
		return refusal(
			"cd-kube-fleet-invalid",
			"The Kubernetes fleet could not be read or initialized.",
			"Fix the HOBO_CD_KUBE_FLEET file: one of ocm|karmada realizer records, and optionally clusterProfiles (see apps/cli/CD.md).",
		);
	}
}

/** The `--camp` list of `agent run`. */
function campsOf(flags: AgentRunFlags): CampId[] {
	return (flags.camp ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "") as CampId[];
}

async function runAgentProcess(
	input: Readonly<{
		flags: AgentRunFlags;
		cwd: string;
		realizer: Realizer;
		machine?: EnrolledMachine;
		store: DurableEventStore;
		tenant: string;
		now: () => number;
		http: HttpTransport;
		env: Readonly<Record<string, string | undefined>>;
	}>,
): Promise<Outcome<Readonly<{ reconcilerId: string; stoppedAt: string }>>> {
	const text = (name: keyof AgentRunFlags) => {
		const v = input.flags[name];
		return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
	};
	const feedUrl = text("feed");
	const reconcilerId = text("reconciler");
	const keyFile = text("key-file");
	const svidFile = text("svid-file");
	const camps = (text("camp") ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "");
	if (
		!feedUrl?.startsWith("https://") ||
		!reconcilerId ||
		!keyFile ||
		!svidFile ||
		camps.length === 0
	)
		return refusal(
			"agent-run-usage",
			"agent run needs --feed https://…/v1/cd/, --reconciler, --key-file, --svid-file and --camp",
			"hobo cd agent run --feed <https://station/v1/cd/> --reconciler <id> --key-file <private.jwk.json> --svid-file <svid> --camp <a,b>",
		);
	const member =
		input.machine && "enrollment" in input.machine
			? input.machine.enrollment
			: undefined;
	let port: number | undefined;
	try {
		port = machineOriginPort(input.env);
		if (port && !member) throw new Error("Missing enrolled machine.");
	} catch {
		return refusal(
			"catalog-binding-invalid",
			"Static origin unavailable.",
			"Set HOBO_CD_MACHINE_ORIGIN_PORT to a port from 1 to 65535 only on an enrolled static member.",
		);
	}
	const { readFile } = await import("node:fs/promises");
	const { resolve } = await import("node:path");
	const parsedKey: unknown = JSON.parse(
		await readFile(resolve(input.cwd, keyFile), "utf8"),
	);
	if (
		typeof parsedKey !== "object" ||
		parsedKey === null ||
		Array.isArray(parsedKey)
	)
		return refusal(
			"agent-jwk-invalid",
			`${keyFile} is not a JWK object`,
			"Pass the agent's private JWK file; it never leaves the agent.",
		);
	const svid = (await readFile(resolve(input.cwd, svidFile), "utf8")).trim();
	const reconciler = agentReconciler({
		feedUrl,
		reconcilerId,
		// SAFETY: checked to be a JSON object above.
		privateJwk: parsedKey as CdJsonObject,
		svid,
		credential: async () =>
			(await readFile(resolve(input.cwd, svidFile), "utf8")).trim(),
		// SAFETY: opaque Camp ids; the feed refuses Camps the agent was not accepted for.
		campIds: camps as CampId[],
		realizer: input.realizer,
		...(input.machine ? { machine: input.machine } : undefined),
		store: input.store,
		tenant: input.tenant,
		now: input.now,
		http: input.http,
		...(input.env.OTEL_EXPORTER_OTLP_ENDPOINT
			? { telemetryEndpoint: input.env.OTEL_EXPORTER_OTLP_ENDPOINT }
			: undefined),
	});
	const abort = new AbortController();
	const stop = () => abort.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	let origin: Awaited<ReturnType<typeof startMachineOrigin>> | undefined;
	try {
		if (member && port) {
			try {
				origin = await startMachineOrigin(
					member,
					port,
					abort.signal,
					input.now,
				);
			} catch {
				return refusal(
					"catalog-binding-invalid",
					"Unable to start the enrolled machine origin.",
					"Check that the loopback port is available.",
				);
			}
		}
		await reconciler.run(abort.signal);
	} finally {
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
		await origin?.close();
	}
	return {
		ok: true,
		value: { reconcilerId, stoppedAt: new Date(input.now()).toISOString() },
	};
}
