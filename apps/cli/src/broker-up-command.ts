import type { ParsedExecutionEvidence } from "@hobo/core/execution-evidence";
import {
	presentAuthMdCredential,
	recordAuthMdDeployment,
} from "./auth-md-command.js";
import { LIVE_EXECUTION, SIMULATED_EXECUTION } from "./execution.js";
import { accountHoboHome, isDefaultHome } from "./hobo-home.js";
import { readOfferJournal } from "./offer-journal.js";
/**
 * `hobo up` composition: deploy through embedded or remote broker.
 *
 * Flow:
 *   resolve target (flag > env > profile > local)
 *   if local: existing embedded path
 *   if remote: discover → anonymous|auth → place
 *
 * Explicit `.with({ provider })` pins hard-fail when that provider is absent
 * from the local broker junction catalog.
 *
 * Remote place uses a mock-capable HTTP client; live multi-broker hosts plug in
 * without changing CLI control flow. Client credentials use real ES256 DPoP +
 * audience-bound JWT-SVID mint/verify. Remaining follow-ons: broker **server**
 * DPoP enforcement and SPIRE Workload API fetch (replace local SVID mint).
 */

import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	CliError,
	type CommandModule,
	type CommandResult,
	compileProjectManifest,
	componentHostExecution,
	createFixtureSession,
	createPlanCommand,
	createUpCommand,
	deploymentIdFor,
	externalBoundaryRefusal,
	hasHostingCustody,
	loadBindleDefinition,
	loadProjectManifest,
	readProjectId,
	withExecution,
	type YardRuntime,
} from "@hobo/commands";
import {
	collectStream,
	manifestHostingPolicy,
	releasedApplicationNames,
	releaseRefusals,
	releaseRejection,
} from "@hobo/control-plane";
import type { EventStore } from "@hobo/core";
import {
	type ComponentHostKind,
	DEFAULT_BARE_METAL_YARD_NAME,
	defaultHoboHome,
	loadBareMetalYardConfig,
} from "./bare-metal-yard.js";
import {
	type BrokerDiscoveryClient,
	type BrokerDiscoveryDocument,
	BrokerDiscoveryError,
	createBrokerDiscoveryClient,
} from "./broker-discovery.js";
import {
	createMockRemoteBrokerState,
	createRemoteBrokerClient,
	type MockRemoteBrokerState,
	type RemoteBrokerClient,
	RemoteBrokerClientError,
	type RemoteOfferBinding,
	type RemotePlaceResult,
} from "./broker-remote-client.js";
import {
	bindleRuntimes,
	resolveBindlePlacement,
	resolveEmbeddedBindlePlacement,
} from "./broker-runtime.js";
import { resolveBrokerTarget, wantsAnonymousMode } from "./broker-target.js";
import {
	type CredentialPresenter,
	createCredentialPresenter,
	resolveAgentPrincipal,
} from "./credential-presenter.js";
import {
	deployServer,
	refuseServerBroker,
	refuseServerBudget,
	refuseStandingServer,
	type ServerDependencies,
	serverPreview,
	serverProject,
	standingServer,
} from "./dedicated-server-command.js";
import { embeddedExecutionYard } from "./embedded-execution-yard.js";
import { getRuntimeHost } from "./host-registry.js";
import {
	cloneAsJson,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";
import { LocalCredentialRefusal } from "./local-container-credentials.js";
import {
	type LocalContainerHost,
	LocalContainerQuarantineError,
} from "./local-container-engine.js";
import { recoverySteps } from "./local-container-isolation.js";
import {
	containerProjectIdentity,
	declaresLocalVolumes,
	loadContainerPlan,
} from "./local-container-plan.js";
import { refuseIncompleteData } from "./local-container-restore.js";
import {
	approvedLocalContainers,
	inspectLocalDestination,
	localAccessCredential,
	type OpenOwnerSession,
	resolveLocalContainerSecrets,
} from "./local-containers.js";
import {
	compiledFileNotice,
	refuseMissingSource,
	resourceList,
	sourceResources,
} from "./local-definition.js";
import {
	hasRunningWorker,
	LocalDeploymentUnhealthy,
	localDeploymentLease,
	startLocalDeployment,
} from "./local-deployment.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	materializeLocalDeploymentSnapshot,
} from "./local-deployment-fingerprint.js";
import { inspectLocalContainers } from "./local-hosting-doctor.js";
import {
	beginLocalTrial,
	LOCAL_TRIAL_ITEM,
	type LocalTrial,
	removeEndedTrial,
} from "./local-trial.js";
import {
	type AuthorizedOffer,
	authorizeAcceptedOffer,
	type ExistingDeployment,
	type OfferAttempt,
} from "./offer-gate.js";
import {
	forgetExpiredClaimTokens,
	lostClaimToken,
	refuseUnsavableClaimToken,
	saveOwnerClaimToken,
	sessionHoboHome,
	withholdClaimToken,
} from "./owner-claim-token.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";
import {
	claimStartedHere,
	claimStartedHereRemediation,
	LocalDeploymentOwnerError,
	localDeploymentHidden,
	localStarter,
	otherTenantRemediation,
	yardDeployStanding,
} from "./project-ownership.js";
import { guardProjectPlace } from "./project-place.js";
import { releaseUnchecked } from "./release-operations.js";
import {
	inspectStaticSite,
	outputSelectionRefusal,
	type StaticSite,
	UnsafeStaticSite,
} from "./static-site.js";
import { staticSiteBindle, staticSiteName } from "./static-site-bindle.js";
import { readTenant } from "./tenant.js";
import { importTypeScriptModule } from "./typescript-module-import.js";
import { undeployableResourceRefusal } from "./undeployable-resource.js";
import { serveProjectOnLocalYard } from "./wasm-host.js";

const systemAssignedPort = async () => 0;

async function importApprovedBindleModule(path: string): Promise<object> {
	const url = pathToFileURL(path).href;
	if (/\.(?:ts|mts)$/u.test(path)) {
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: an ESM namespace loaded from the verified execution tree.
		return (await importTypeScriptModule(path)) as object;
	}
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: an ESM namespace loaded from the verified execution tree.
	return (await import(url)) as object;
}

async function loadApprovedBindleDefinition(projectDir: string) {
	return loadBindleDefinition(projectDir, {
		importModule: importApprovedBindleModule,
	});
}

const NO_RELEASES: Pick<EventStore, "read"> = {
	async *read() {},
};

async function refuseUncheckedRelease(
	store: Pick<EventStore, "read">,
	artifact: Awaited<ReturnType<typeof loadProjectManifest>>,
	projectDir: string,
	tenant: string | undefined,
	now: () => number,
): Promise<CommandResult | undefined> {
	const deploymentId = deploymentIdFor(projectDir);
	const bindles = [artifact, await compileProjectManifest(projectDir)].filter(
		(bindle) => bindle !== null,
	);
	const refusals = await Promise.all(
		bindles.map((bindle) =>
			releaseRefusals(store, {
				bindle,
				deploymentId,
				tenant: tenant ?? "local",
				history: [],
				serving: false,
				nowMs: now(),
				providers: async () => [],
			}),
		),
	);
	const undeclared =
		bindles.length === 0 && (await releasedApplicationNames(store)).length > 0;
	const { reason, remediations } = undeclared
		? releaseUnchecked(deploymentId, "declaration-missing")
		: releaseRejection(
				deploymentId,
				refusals.find((found) => found.length > 0) ?? [],
			);
	if (remediations.length === 0) return undefined;
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_PLAN_REJECTED",
		message: `hobo up rejected: ${reason}`,
		remediation: [
			"A remote broker receives only the name of a Bindle, so it cannot check this one. Deploy without --broker, on the host that holds the release record.",
			...remediations.map(
				(item) => `${item.resource} (${item.code}): ${item.remediation}`,
			),
		],
		data: { command: "up", deploymentId, reason, remediations },
	};
}

export interface BrokerAwareUpCommandDeps {
	readonly authMdFetch?: typeof fetch;
	readonly discovery?: BrokerDiscoveryClient;
	readonly presenter?: CredentialPresenter;
	/** Inject remote client factory (tests). */
	readonly createRemoteClient?: (brokerUri: string) => RemoteBrokerClient;
	/** Shared mock state for in-process remote lane tests. */
	readonly mockRemote?: MockRemoteBrokerState;
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: () => number;
	/**
	 * Shared Yard runtime for the local event-sourced deploy lane (claim/inspect).
	 * When set, local `hobo up` prefers the cloud mock orchestrator path so
	 * deployments land on the durable log; broker placement+serve remains the
	 * offline bindle-source path when no runtime is wired.
	 */
	readonly runtime?: YardRuntime;
	readonly execution?: ParsedExecutionEvidence;
	readonly offerRuntime?: YardRuntime;
	readonly accountHome?: () => string | undefined;
	readonly ownerAbsent?: boolean;

	readonly localYardReady?: boolean;
	readonly approvedContainers?: `sha256:${string}`;
	/** Product composition keeps the self-hosted process running beyond CLI exit. */
	readonly persistentLocal?: boolean;
	readonly unattended?: boolean;
	readonly trialRuntime?: YardRuntime;
	readonly ownershipStore?: YardRuntime["store"] | undefined;
	readonly localContainerHost?: LocalContainerHost | undefined;
	/** Starts the persistent local deployment (default: the real worker process). */
	readonly startLocalDeployment?: typeof startLocalDeployment;
	readonly ownerEntries?: ((cwd: string) => OwnerStoreEntries) | undefined;
	readonly openOwnerSession?: OpenOwnerSession | undefined;
	readonly allocateLocalPort?: () => Promise<number>;
	readonly server?: Pick<
		ServerDependencies,
		"transport" | "timing" | "prepareAccess" | "ownerFor"
	>;
}

export function createBrokerAwareUpCommand(
	deps: BrokerAwareUpCommandDeps = {},
): CommandModule<"up"> {
	const presenter = deps.presenter ?? createCredentialPresenter();
	const yardUp =
		deps.runtime !== undefined && deps.localYardReady !== false
			? guardProjectPlace(
					"up",
					createUpCommand({
						runtime: deps.runtime,
						...(deps.execution && { execution: deps.execution }),
					}),
					{ unattended: deps.unattended === true },
				)
			: null;
	const { runtime: planRuntime } = deps;
	const offerPlan =
		planRuntime &&
		((unclaimed: boolean) =>
			createPlanCommand({
				runtime: { ...planRuntime, deployment: { kind: "cloud" } },
				...(unclaimed && { session: createFixtureSession() }),
			}));

	const up: CommandModule<"up"> = {
		run: async (input) => {
			const { context, flags, emitProgress } = input;
			const env = commandEnv(deps, context);
			const projectDir =
				// SAFETY: assertion required at this I/O or test boundary.
				(context as { projectDir?: string }).projectDir ??
				(isJsonString(flags.cwd) ? flags.cwd : context.cwd);
			const hoboHome =
				isJsonString(flags.home) && flags.home.length > 0
					? flags.home
					: defaultHoboHome(env);
			const ownerAbsent =
				deps.ownerAbsent === true || resolveAgentPrincipal(env) !== null;
			const ownerHome = ownerAbsent ? sessionHoboHome(env) : undefined;
			let ownerClaim: string | undefined;
			let shownClaim: JsonObject | undefined;
			let askingBroker = false;
			const askBroker = async <T>(request: () => Promise<T>): Promise<T> => {
				askingBroker = true;
				const answer = await request();
				askingBroker = false;
				return answer;
			};
			let signOutWarning: string | undefined;

			try {
				const selection = outputSelectionRefusal(context.cwd, projectDir);
				if (selection) return selection;
				const target = resolveBrokerTarget({
					flags: {
						broker: flags.broker,
						brokerUri: flags.brokerUri,
						anonymous: flags.anonymous,
						temporary: flags.temporary,
					},
					env,
					hoboHome,
				});
				if (deps.approvedContainers && target.kind !== "local")
					return refuseUnapprovedTarget(projectDir, hoboHome);
				const site = await inspectStaticSite(projectDir);
				if (
					site &&
					(target.kind !== "local" ||
						(loadBareMetalYardConfig(hoboHome)?.componentHost ?? "local") !==
							"local")
				)
					return {
						ok: false,
						status: "refused",
						code: "HOBO_STATIC_SITE_LOCAL_ONLY",
						message:
							"A prebuilt folder requires a local Yard with the local component host.",
						remediation: [
							"Use a local broker and Yard, or deliver a pinned package through a registered Yard with `hobo cd`.",
						],
					};
				let localInputsHash: `sha256:${string}` | undefined;
				if (target.kind === "local") {
					try {
						localInputsHash = await fingerprintLocalDeployment(
							projectDir,
							hoboHome,
							site,
						);
					} catch {}
				}
				const boundary = site
					? undefined
					: await externalBoundaryRefusal(projectDir, "up");
				if (boundary !== undefined) return boundary;
				const financialManifest = site
					? null
					: await loadProjectManifest(projectDir);
				if (
					flags.rotateAccess &&
					(target.kind !== "local" ||
						site ||
						(yardUp && financialManifest) ||
						!(await localAccessCredential(projectDir, hoboHome)))
				)
					return refuseAccessRotation();
				const recorded =
					deps.runtime &&
					hasHostingCustody(
						await collectStream(
							deps.runtime.store,
							`deployment:${deploymentIdFor(projectDir)}`,
						),
					);
				const financialRequired = Boolean(
					recorded ||
						deps.runtime?.hostingBudgetRequired ||
						flags.budgetId ||
						deps.runtime?.defaultHostingBudgetId ||
						(financialManifest &&
							manifestHostingPolicy(financialManifest).required),
				);
				const budgetRequiredNow = () =>
					financialRequired ||
					Boolean(
						deps.runtime?.hostingBudgetRequired ||
							deps.runtime?.defaultHostingBudgetId ||
							flags.budgetId,
					);
				if (
					budgetRequiredNow() &&
					(target.kind !== "local" || !yardUp || !financialManifest)
				)
					return refuseBudgetFallback();
				const localInputsCurrent = async () => {
					if (!localInputsHash) return false;
					try {
						return (
							(await fingerprintLocalDeployment(projectDir, hoboHome, site)) ===
							localInputsHash
						);
					} catch {
						return false;
					}
				};
				const checkFallbackInputs = async () => {
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					const currentBoundary = site
						? undefined
						: await externalBoundaryRefusal(projectDir, "up");
					if (currentBoundary !== undefined) return currentBoundary;
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					if (budgetRequiredNow()) return refuseBudgetFallback();
					return undefined;
				};
				const unsupportedMode = () => ({
					ok: false,
					status: "rejected",
					code: "HOBO_DEPLOYMENT_MODE_UNSUPPORTED",
					message: "This broker placement does not support --mode.",
					remediation: [
						"Omit --mode, or use a Yard with desired-state delivery.",
					],
					data: { command: "up" },
				});
				if (flags.mode && target.kind !== "local") return unsupportedMode();
				const { ownershipStore } = deps;
				if (target.kind === "local") {
					if (await localDeploymentHidden(projectDir))
						return (await localStarter(projectDir)) === "this-account"
							? refuseSignedOutStart(claimStartedHereRemediation)
							: refuseOtherOwner();
					const standing =
						yardUp && financialManifest && ownershipStore
							? await yardDeployStanding(
									ownershipStore,
									projectDir,
									wantsAnonymousMode(flags),
								)
							: "open";
					if (standing === "other-owner") return refuseOtherOwner();
					if (standing === "started-signed-out")
						return refuseSignedOutStart([
							claimStartedHere,
							otherTenantRemediation,
						]);
				}

				// Local zero-config: prefer event-sourced Yard lane when runtime is wired
				// (preserves claim/inspect). Fall back to broker-runtime placement+serve
				// when a bindle() source is present without a cloud runtime.
				// `up --what-if`: the change set, never applied. The Yard lane
				// computes it from the durable log; the local lane only names what
				// it would place; a remote broker cannot answer it without placing.
				const authorizeFrom = (home: string) =>
					authorizeAcceptedOffer({
						runtime: deps.offerRuntime ?? deps.runtime,
						projectDir,
						home,
						nowMs: (deps.now ?? Date.now)(),
						ownerAbsent,
					});
				const resolveGate = async () => {
					const given = await authorizeFrom(hoboHome);
					if (
						given.kind === "refused" ||
						ownerHome === undefined ||
						ownerHome === hoboHome
					)
						return given;
					const session = await authorizeFrom(ownerHome);
					return session.kind === "none" ? given : session;
				};
				const gate = await resolveGate();
				const server =
					gate.kind === "authorized" ? gate.offer.server : undefined;
				if (!server) {
					const standing = await standingServer(deps.env, projectDir);
					if (standing) return refuseStandingServer(standing);
				}
				if (server && target.kind !== "local")
					return refuseServerBroker(server);
				if (server && budgetRequiredNow()) return refuseServerBudget(server);
				if (server && deps.approvedContainers)
					return refuseUnapprovedTarget(projectDir, hoboHome);
				if (flags.whatIf) {
					if (server) return serverPreview(server);
					if (target.kind !== "local")
						return {
							ok: false,
							status: "usage_error",
							code: "HOBO_USAGE",
							message:
								"hobo up --what-if is answered by the local Yard; a remote broker has no side-effect-free preview",
							remediation: ["Run `hobo plan` against the local Yard instead."],
							data: { command: "up", whatIf: true },
						};
					if (yardUp && !site && !flags.rotateAccess) {
						const planned = await yardUp.run(input);
						if (planned.code !== "HOBO_CLI_STUB") return planned;
					}
					if (budgetRequiredNow()) return refuseBudgetFallback();
					const inputFailure = await checkFallbackInputs();
					if (inputFailure) return inputFailure;
					if (flags.mode) return unsupportedMode();
					const definition = site
						? { name: staticSiteName(projectDir) }
						: await loadBindleDefinition(projectDir);
					const notice = site
						? undefined
						: await compiledFileNotice(projectDir);
					if (
						flags.rotateAccess &&
						!(
							definition &&
							"resources" in definition &&
							(await approvedLocalContainers({
								projectDir,
								hoboHome,
								definition,
								...(localInputsHash && { workloadDigest: localInputsHash }),
								host: deps.localContainerHost,
								preview: true,
							}))
						)
					)
						return refuseAccessRotation();
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					if (budgetRequiredNow()) return refuseBudgetFallback();
					return definition === null
						? refuseMissingSource(projectDir, true)
						: {
								ok: true,
								status: "ok",
								code: "HOBO_OK",
								message: site
									? `Would serve ${site.summary.files} files (${site.summary.bytes} bytes) on the local Yard at a loopback URL. Run hobo up with the same --cwd to start.`
									: [
											`hobo up --what-if would place bindle ${definition.name} on the local Yard${flags.rotateAccess ? " and replace its access credential" : ""}${"resources" in definition ? resourceList(definition) : ""}`,
											notice,
										]
											.filter(Boolean)
											.join("\n"),
								data: {
									command: "up",
									whatIf: true,
									mode: "local",
									projectDir,
									bindle: definition.name,
									...("resources" in definition && {
										resources: sourceResources(definition),
									}),
									...("resources" in definition &&
										bindleRuntimes(definition).includes("oci") && {
											componentHost: "oci",
										}),
									...(site && {
										staticSite: site.summary,
										contentFingerprint: localInputsHash,
									}),
								},
							};
				}

				if (gate.kind === "refused") return gate.refusal;
				const accountHome =
					ownerAbsent && gate.kind === "none"
						? (deps.accountHome ?? accountHoboHome)()
						: undefined;
				if (accountHome !== undefined) {
					const { decision } = await readOfferJournal({
						home: accountHome,
						projectDir,
					});
					if (decision?.kind === "declined") {
						const accountGate = await authorizeFrom(accountHome);
						if (accountGate.kind === "refused") return accountGate.refusal;
					}
				}
				const offer = gate.kind === "authorized" ? gate.offer : undefined;
				const requestRefusal = offer?.refuseRequest({
					target:
						server?.target ??
						(target.kind === "local" ? LOCAL_YARD : target.uri),
					revision: Boolean(flags.to || flags.rollback),
					camp: flags.camp,
				});
				if (requestRefusal) return requestRefusal;
				if (offer && server) {
					return deployServer({
						offer,
						server,
						project: serverProject(deps.env, projectDir),
						dependencies: {
							env,
							signInHome: hoboHome,
							...deps.server,
							ownerEntries: deps.ownerEntries,
							openSession: deps.openOwnerSession,
							progress: emitProgress,
						},
					});
				}

				if (target.kind === "local") {
					const trialRefusal = offer?.refuseTrial(LOCAL_YARD, undefined);
					if (trialRefusal) return trialRefusal;
					// Event-sourced Yard lane when runtime is wired (claim/inspect).
					if (yardUp && offerPlan && !site && !flags.rotateAccess) {
						const unclaimed = flags.anonymous || flags.temporary;
						if (deps.runtime && !budgetRequiredNow()) {
							const refused = await undeployableResourceRefusal(
								deps.runtime,
								projectDir,
								{
									env,
									region: flags.region,
									unclaimed,
								},
							);
							if (refused) return refused;
						}
						let attempt: OfferAttempt | undefined;
						if (offer) {
							const planned = await offerPlan(unclaimed).run({
								...input,
								flags: { ...flags, camp: null, target: null },
							});
							if (planned.code !== "HOBO_CLI_STUB") {
								if (planned.ok === false) return planned;
								const refusal = offer.refusePlacement(
									plannedResources(cloneAsJson(planned.data?.resources)),
								);
								if (refusal) return refusal;
								attempt = await offer.requested(
									LOCAL_YARD,
									readProjectId(projectDir),
								);
							}
						}
						const yardResult = await yardUp.run(input);
						if (yardCreatedNothing(yardResult)) await attempt?.refused();
						// Only fall through when the Yard path is a pure stub (no manifest).
						if (yardResult.code !== "HOBO_CLI_STUB") {
							if (offer && yardResult.ok)
								await recordSettled(
									offer,
									LOCAL_YARD,
									deploymentIdFor(projectDir),
									"confirmed",
									emitProgress,
								);
							return {
								...yardResult,
								data: {
									// SAFETY: assertion required at this I/O or test boundary.
									...(yardResult.data as JsonObject),
									mode: "local",
									...(offer && { offer: offer.consent }),
								},
							};
						}
					}
					if (budgetRequiredNow()) return refuseBudgetFallback();
					const inputFailure = await checkFallbackInputs();
					if (inputFailure) return inputFailure;
					if (flags.mode) return unsupportedMode();

					const definition = site
						? { name: staticSiteName(projectDir) }
						: await loadBindleDefinition(projectDir);
					if (!(await localInputsCurrent())) return refuseChangedInputs();
					if (budgetRequiredNow()) return refuseBudgetFallback();
					if (definition === null)
						return refuseMissingSource(projectDir, false);
					const notice = site
						? undefined
						: await compiledFileNotice(projectDir);
					if (!localInputsHash) return refuseChangedInputs();
					const result = await runLocalUp({
						projectDir,
						workloadDigest: localInputsHash,
						...(site && { site }),
						inputsCurrent: localInputsCurrent,
						approvedContainers: deps.approvedContainers,
						hoboHome,
						emitProgress,
						onSignOutFailure: (message) => {
							signOutWarning = message;
						},
						offer,
						budgetRequired: budgetRequiredNow,
						persistent: deps.persistentLocal === true,
						trialRuntime: deps.trialRuntime,
						rotateAccess: flags.rotateAccess === true,
						ownerEntries: deps.ownerEntries,
						openOwnerSession: deps.openOwnerSession,
						containerHost: deps.localContainerHost,
						start: deps.startLocalDeployment ?? startLocalDeployment,
						allocatePort: deps.allocateLocalPort ?? systemAssignedPort,
						ttlSeconds: wantsAnonymousMode(flags)
							? localTtlSeconds(env.HOBO_LOCAL_DEPLOYMENT_TTL_SECONDS)
							: 0,
					}).catch((error) => {
						if (error instanceof LocalDeploymentOwnerError)
							return refuseOtherOwner();
						throw error;
					});
					return {
						...result,
						message: [result.message, result.ok && notice]
							.filter(Boolean)
							.join("\n"),
						...(signOutWarning && {
							data: { ...result.data, warning: signOutWarning },
						}),
					};
				}

				const definition = await loadBindleDefinition(projectDir);
				if (definition === null) {
					return {
						ok: false,
						status: "no_bindle",
						code: "HOBO_UP_NO_BINDLE",
						message: `hobo up: no loadable bindle in ${projectDir}`,
						remediation: [
							"Add src/bindle.ts (or dist/bindle.js) exporting a default bindle.",
							"See examples/hello-bindle for the minimal shape.",
						],
						data: { command: "up", projectDir },
					};
				}

				const unchecked = await refuseUncheckedRelease(
					deps.ownershipStore ?? NO_RELEASES,
					financialManifest,
					projectDir,
					readTenant(env),
					deps.now ?? Date.now,
				);
				if (unchecked) return unchecked;

				// Remote path
				emitProgress(
					`hobo up: remote broker ${target.uri} (mode=${target.mode}, source=${target.source})`,
				);

				const client =
					deps.createRemoteClient?.(target.uri) ??
					createRemoteBrokerClient({
						brokerUri: target.uri,
						...(deps.authMdFetch === undefined
							? undefined
							: { fetchImpl: deps.authMdFetch }),
						...(deps.discovery ? { discovery: deps.discovery } : undefined),
						...(deps.mockRemote
							? { mock: deps.mockRemote }
							: deps.createRemoteClient
								? undefined
								: // HONEST SCOPE: without a live broker, unit tests inject mockRemote;
									// composed CLI without mock fails discovery closed against real URI.
									{}),
					});

				let discovery: BrokerDiscoveryDocument;
				try {
					discovery = await askBroker(() => client.discover());
				} catch (error) {
					if (error instanceof BrokerDiscoveryError) {
						return {
							ok: false,
							status: "discovery_failed",
							code: error.code,
							message: `hobo up: ${ownerAbsent ? "broker discovery failed." : error.message}`,
							remediation: [
								"Verify the broker URI is reachable and serves /.well-known/hobo-broker.",
								"Run `hobo up` without --broker for the local embedded path.",
								`Try \`hobo login --broker ${target.uri}\` for authenticated remote use.`,
							],
							data: {
								command: "up",
								projectDir,
								brokerUri: target.uri,
							},
						};
					}
					throw error;
				}

				if (offer && !discovery.supportsOfferBinding)
					return {
						ok: false,
						status: "offer_binding_unsupported",
						code: "HOBO_UP_OFFER_BINDING_UNSUPPORTED",
						message: `hobo up: broker ${discovery.brokerId} cannot bind a deployment to accepted offer ${offer.consent.offerDigest}. Nothing was deployed.`,
						remediation: [
							"Use a broker that advertises supportsOfferBinding in discovery.",
							`Run \`${offer.withdrawCommand}\` to deploy this project without an offer.`,
						],
						data: {
							command: "up",
							projectDir,
							brokerUri: target.uri,
							brokerId: discovery.brokerId,
							offer: offer.consent,
						},
					};
				const trialRefusal = offer?.refuseTrial(
					target.uri,
					discovery.trialCleanupProviders ?? [],
				);
				if (trialRefusal) return trialRefusal;
				const binding: RemoteOfferBinding | undefined = offer && {
					...offer.consent,
					providerIds: offer.providerIds,
				};

				const tenant = readTenant(env);
				const agentCredential =
					discovery.resourceMetadataUrl === undefined
						? null
						: await presentAuthMdCredential({
								hoboHome,
								resource: target.uri,
								metadataUrl: discovery.resourceMetadataUrl,
								project: env.HOBO_PROJECT ?? definition.name,
								...(tenant === undefined ? undefined : { tenant }),
								...(deps.authMdFetch === undefined
									? undefined
									: { fetchImpl: deps.authMdFetch }),
								operationUrl: new URL(
									discovery.placeEndpoint,
									`${target.uri}/`,
								).toString(),
							});
				const wantAnonymous = target.mode === "anonymous";
				// Also enter anonymous when auth has no principal and broker allows it
				// only if explicitly requested via --anonymous/--temporary (product: opt-in).
				if (wantAnonymous) {
					if (!discovery.supportsAnonymous) {
						return {
							ok: false,
							status: "anonymous_not_supported",
							code: "HOBO_ANON_NOT_SUPPORTED",
							message: `hobo up: broker ${discovery.brokerId} does not advertise anonymous/temporary deploy`,
							remediation: [
								`Run \`hobo login --broker ${target.uri}\` then \`hobo up --broker ${target.uri}\`.`,
								"Pick a broker that advertises supportsAnonymous in discovery.",
								"Fall back to local: `hobo up` with no --broker flags.",
							],
							data: {
								command: "up",
								projectDir,
								brokerUri: target.uri,
								brokerId: discovery.brokerId,
								authMethods: discovery.authMethods,
								supportsAnonymous: false,
							},
						};
					}

					if (ownerAbsent) {
						const refusal = await refuseUnsavableClaimToken(ownerHome);
						if (refusal) return refusal;
					}
					emitProgress(
						"hobo up: requesting anonymous/temporary session (discovery allows)",
					);
					const { value: session, attempt } = await requestUnderOffer(
						offer,
						target.uri,
						() =>
							askBroker(() =>
								client.createAnonymousSession({
									bindleName: definition.name,
									...(binding && { offer: binding }),
								}),
							),
					);
					if (ownerHome !== undefined) {
						ownerClaim = await saveOwnerClaimToken(
							ownerHome,
							target.uri,
							session,
						);
						if (!ownerClaim)
							return lostClaimToken(
								withholdClaimToken(session.expiresAt, session),
							);
					}
					const claimAccess = ownerClaim
						? { claimHint: ownerClaim }
						: {
								claimToken: session.claimToken,
								claimUrl: session.claimUrl,
								claimHint: `hobo claim <account> --broker ${target.uri} --token-file -`,
							};
					if (!ownerAbsent)
						shownClaim = { ...claimAccess, expiresAt: session.expiresAt };
					const credential =
						agentCredential ??
						presenter.presentAnonymous({
							audience: discovery.issuer,
							ephemeralPrincipal: session.ephemeralPrincipal,
							accessToken: session.accessToken,
							expiresAt: session.expiresAt,
						});
					const answered = await askBroker(() =>
						client.place({
							bindleName: definition.name,
							projectDir,
							camp: flags.camp ?? offer?.camp ?? null,
							credential,
							anonymous: true,
							claimToken: session.claimToken,
							...(binding && { offer: binding }),
						}),
					);

					const { placed, restrictions, principal, expiresAt } = ((answer) =>
						ownerAbsent ? withholdClaimToken(answer, session) : answer)({
						placed: answered,
						restrictions: session.restrictions,
						principal: credential.principal,
						expiresAt: session.expiresAt,
					});

					emitProgress(
						`hobo up: temporary deployment ${placed.primaryUrl} — claim before ${expiresAt}`,
					);
					if (ownerAbsent) {
						emitProgress(
							`hobo up: only the owner can claim it, with this session's HoBo home: ${claimAccess.claimHint}`,
						);
					} else {
						emitProgress(
							`hobo up: claim token (shown once; save it to a file only you can read): ${session.claimToken}`,
						);
						emitProgress(
							`hobo up: claim with: ${claimAccess.claimHint} and paste the claim token on standard input`,
						);
					}
					const unbound = await settleRemoteOffer(
						offer,
						placed,
						target.uri,
						emitProgress,
						{ ...claimAccess, expiresAt },
					);
					await recordAuthMdDeployment(
						hoboHome,
						credential,
						answered.deploymentId,
					);
					if (unbound) return unbound;

					return {
						ok: true,
						status: "deployed_anonymous",
						code: "HOBO_OK",
						message: `hobo up: anonymous deploy of ${definition.name} at ${placed.primaryUrl} (claim by ${expiresAt})${ownerAbsent ? `. Only the owner can claim it, with this session's HoBo home: ${claimAccess.claimHint}` : ""}${existingNotice(attempt, placed)}`,
						data: {
							command: "up",
							projectDir,
							bindleName: definition.name,
							brokerUri: target.uri,
							brokerId: discovery.brokerId,
							mode: "anonymous",
							deploymentId: placed.deploymentId,
							primaryUrl: placed.primaryUrl,
							...claimAccess,
							expiresAt,
							ttlSeconds: session.ttlSeconds,
							restrictions,
							principal,
							principalKind: principal.kind,
							credentialScheme: credential.scheme,
							resources: placed.resources,
							...remoteOfferData(offer, attempt, placed),
						},
					};
				}

				// Authenticated remote
				const credential =
					agentCredential ??
					(await presenter.presentAuthenticated({
						audience: discovery.issuer,
						hoboHome,
						env,
						requirePrincipal: true,
					}));
				if (credential === null) {
					return {
						ok: false,
						status: "no_principal",
						code: "HOBO_UP_NO_PRINCIPAL",
						message:
							"hobo up: authenticated remote deploy needs a principal (login or agent SVID)",
						remediation: [
							`Run \`hobo login --broker ${target.uri}\`.`,
							"Or set HOBO_AGENT_SVID / HOBO_AGENT_ID for a workload principal.",
							"Or use `--anonymous` / `--temporary` if the broker advertises support.",
							"Local fallback: `hobo up` with no --broker flags.",
						],
						data: {
							command: "up",
							projectDir,
							brokerUri: target.uri,
							brokerId: discovery.brokerId,
						},
					};
				}

				emitProgress(
					`hobo up: authenticated as ${credential.principal.kind}:${credential.principal.id} (${credential.scheme})`,
				);
				const { value: placed, attempt } = await requestUnderOffer(
					offer,
					target.uri,
					() =>
						askBroker(() =>
							client.place({
								bindleName: definition.name,
								projectDir,
								camp: flags.camp ?? offer?.camp ?? null,
								credential,
								anonymous: false,
								...(binding && { offer: binding }),
							}),
						),
				);

				const unbound = await settleRemoteOffer(
					offer,
					placed,
					target.uri,
					emitProgress,
				);
				await recordAuthMdDeployment(hoboHome, credential, placed.deploymentId);
				if (unbound) return unbound;

				return {
					ok: true,
					status: "deployed",
					code: "HOBO_OK",
					message: `hobo up: placed ${definition.name} on remote broker ${discovery.brokerId} as ${credential.principal.id}${existingNotice(attempt, placed)}`,
					data: {
						command: "up",
						projectDir,
						bindleName: definition.name,
						brokerUri: target.uri,
						brokerId: discovery.brokerId,
						mode: "auth",
						deploymentId: placed.deploymentId,
						primaryUrl: placed.primaryUrl,
						principal: credential.principal,
						principalKind: credential.principal.kind,
						...(credential.humanPrincipal
							? {
									humanPrincipal: credential.humanPrincipal,
									humanPrincipalKind: credential.humanPrincipal.kind,
								}
							: undefined),
						credentialScheme: credential.scheme,
						resources: placed.resources,
						...remoteOfferData(offer, attempt, placed),
						// Dual principal is explicit in data — agents are never collapsed into human.
						dualPrincipal: credential.humanPrincipal !== undefined,
					},
				};
			} catch (error) {
				if (error instanceof UnsafeStaticSite) return error.refusal();
				const warning = signOutWarning && { warning: signOutWarning };
				if (error instanceof LocalCredentialRefusal) {
					const refusal = error.refusal();
					return { ...refusal, data: { ...refusal.data, ...warning } };
				}
				if (error instanceof CliError) throw error;
				if (error instanceof RemoteBrokerClientError) {
					return {
						ok: false,
						status: "remote_error",
						code: error.code,
						message: ownerAbsent
							? `hobo up: the broker request failed.${unconfirmedClaim(ownerClaim)}`
							: `hobo up: ${error.message}${unconfirmedOwnClaim(shownClaim)}`,
						remediation: [
							`Run \`hobo login --broker <uri>\` for authenticated remote use.`,
							"Check discovery/anonymous support on the target broker.",
							"Local fallback: `hobo up` with no --broker flags.",
						],
						data: {
							command: "up",
							projectDir,
							hoboHome,
							...(ownerAbsent
								? ownerClaim && { claimHint: ownerClaim }
								: { ...error.data, ...shownClaim }),
						},
					};
				}
				if (error instanceof LocalContainerQuarantineError)
					return {
						ok: false,
						status: "needs-human",
						code: "HOBO_LOCAL_CONTAINERS_QUARANTINED",
						message: `hobo up: ${error.message}`,
						remediation: recoverySteps(error.drift.commands),
						data: { command: "up", projectDir, hoboHome, ...warning },
					};
				const message =
					ownerAbsent && askingBroker
						? "the broker request failed."
						: error instanceof Error
							? error.message
							: String(error);
				return {
					ok: false,
					status: "error",
					code: "HOBO_UP_FAILED",
					message: `hobo up: ${message}${unconfirmedClaim(ownerClaim)}${unconfirmedOwnClaim(shownClaim)}`,
					remediation:
						error instanceof LocalDeploymentUnhealthy
							? error.remediation
							: [
									"Run `hobo doctor` to check local hosting and runtime tools.",
									"Use `hobo dev` for a long-lived serve on a free port.",
									"Re-run with --verbose for progress lines.",
								],
					data: {
						command: "up",
						projectDir,
						hoboHome,
						error: message,
						...(ownerClaim && { claimHint: ownerClaim }),
						...shownClaim,
						...warning,
					},
				};
			}
		},
	};
	const labelled = withExecution("up", up, ({ data }) =>
		data?.mode === "anonymous" || data?.mode === "auth"
			? deps.mockRemote
				? SIMULATED_EXECUTION
				: LIVE_EXECUTION
			: data?.server !== undefined
				? LIVE_EXECUTION
				: componentHostExecution(
						String(
							data?.componentHost ??
								(deps.approvedContainers ? "oci" : "local"),
						),
					),
	);
	return {
		implemented: true,
		run: async (input) => {
			const env = commandEnv(deps, input.context);
			if (!input.flags.whatIf)
				await forgetExpiredClaimTokens(
					sessionHoboHome(env),
					(deps.now ?? Date.now)(),
				);
			const result = await labelled.run(input);
			if (deps.ownerAbsent !== true && resolveAgentPrincipal(env) === null)
				return result;
			return withoutOwnerDetails(result, [
				sessionHoboHome(env),
				input.flags.home,
			]);
		},
	};
}

function commandEnv(
	deps: Pick<BrokerAwareUpCommandDeps, "env">,
	context: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
): NodeJS.ProcessEnv {
	return deps.env ?? context.env ?? process.env;
}

function unconfirmedClaim(command: string | undefined): string {
	return command
		? ` If the broker created a deployment, the owner can claim it with this session's HoBo home: ${command}`
		: "";
}

function unconfirmedOwnClaim(access: JsonObject | undefined): string {
	return access
		? ` If the broker created a deployment, claim it before ${access.expiresAt}: run ${access.claimHint} and paste this claim token, shown once: ${access.claimToken}`
		: "";
}

function withoutOwnerDetails(
	result: CommandResult,
	homes: readonly (string | null | undefined)[],
): CommandResult {
	const hide = (text: string) =>
		homes
			.map((home) => home?.replace(/[\\/]+$/u, ""))
			.reduce<string>(
				(shown, home) =>
					home && isAbsolute(home)
						? shown.replaceAll(
								new RegExp(
									`(?<![\\w.:/-])${home.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")}(?![\\w-])`,
									"gu",
								),
								"HOBO_HOME",
							)
						: shown,
				text,
			);
	const {
		projectDir: _projectDir,
		hoboHome: _hoboHome,
		error: _error,
		...data
	} = result.data ?? {};
	return {
		...result,
		...(result.message !== undefined && { message: hide(result.message) }),
		...(result.remediation && { remediation: result.remediation.map(hide) }),
		data,
	};
}

function plannedResources(value: JsonValue | undefined) {
	if (!Array.isArray(value)) return [];
	return value.filter(isJsonObject).map((resource) => ({
		capability: String(resource.name),
		providerId: String(resource.provider),
		productId: isJsonString(resource.productId)
			? resource.productId
			: undefined,
	}));
}

const LOCAL_YARD = "local Yard";

async function requestUnderOffer<T>(
	offer: AuthorizedOffer | undefined,
	target: string,
	request: () => Promise<T>,
): Promise<{ readonly value: T; readonly attempt: OfferAttempt | undefined }> {
	const attempt = await offer?.requested(target);
	try {
		return { value: await request(), attempt };
	} catch (error) {
		if (error instanceof RemoteBrokerClientError && error.nothingCreated)
			await attempt?.refused();
		throw error;
	}
}

const EXISTING_NOTICES = {
	no: "",
	yes: ". This offer already created that deployment, so changes made since then were not deployed. Accept a new offer to deploy them separately.",
	possible:
		". An earlier request for this offer had no confirmed result. If it created this deployment, changes made since then were not deployed.",
} satisfies Readonly<Record<ExistingDeployment, string>>;

function existingNotice(
	attempt: OfferAttempt | undefined,
	placed: RemotePlaceResult,
): string {
	return EXISTING_NOTICES[attempt?.existing(placed.deploymentId) ?? "no"];
}

function remoteOfferData(
	offer: AuthorizedOffer | undefined,
	attempt: OfferAttempt | undefined,
	placed: RemotePlaceResult,
) {
	return (
		offer &&
		attempt && {
			offer: offer.consent,
			existingDeployment: attempt.existing(placed.deploymentId),
		}
	);
}

function yardCreatedNothing(result: CommandResult): boolean {
	return (
		result.code === "HOBO_CLI_STUB" ||
		(result.status === "rejected" && !result.data?.delivery)
	);
}

async function recordSettled(
	offer: AuthorizedOffer,
	target: string,
	deploymentId: string,
	outcome: "confirmed" | "terms-not-confirmed",
	emitProgress: (message: string) => void,
): Promise<string | undefined> {
	try {
		return await offer.settled(target, deploymentId, outcome);
	} catch {
		emitProgress(
			`hobo up: deployed ${deploymentId}, but its link to offer ${offer.consent.offerDigest} was not saved. Run hobo up again to save it.`,
		);
		return undefined;
	}
}

async function settleRemoteOffer(
	offer: AuthorizedOffer | undefined,
	placed: RemotePlaceResult,
	target: string,
	emitProgress: (message: string) => void,
	access: JsonObject = {},
) {
	if (offer === undefined) return undefined;
	const honoured =
		placed.offerDigest === offer.consent.offerDigest &&
		placed.providerIds?.length === offer.providerIds.length &&
		offer.providerIds.every((id) => placed.providerIds?.includes(id));
	const replaced = await recordSettled(
		offer,
		target,
		placed.deploymentId,
		honoured ? "confirmed" : "terms-not-confirmed",
		emitProgress,
	);
	if (honoured && replaced === undefined) return undefined;
	return {
		ok: false,
		status: "offer_not_honoured",
		code: "HOBO_UP_OFFER_NOT_HONOURED",
		message: `hobo up: ${target} created deployment ${placed.deploymentId} without confirming accepted offer ${offer.consent.offerDigest}.${replaced === undefined ? "" : ` The offer had already created ${replaced}.`}`,
		remediation: [
			`Inspect ${placed.deploymentId} on ${target} and remove it if its terms are not the ones you accepted.`,
		],
		data: {
			command: "up",
			brokerUri: target,
			deploymentId: placed.deploymentId,
			primaryUrl: placed.primaryUrl,
			...access,
			...(replaced !== undefined && { earlierDeploymentId: replaced }),
			offer: offer.consent,
			placedProviderIds: placed.providerIds ?? [],
		},
	};
}

function refuseChangedInputs(stage?: string) {
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_UP_INPUTS_CHANGED",
		message:
			"Local project inputs changed or became unavailable during placement; retry the deployment.",
		data: { command: "up", ...(stage ? { stage } : undefined) },
	};
}

function refuseBudgetFallback() {
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
		message:
			"budgeted hosting requires a configured authoritative hosting runtime; placement and local fallback cannot waive financial admission",
		data: { command: "up", budgetRequired: true },
	};
}

function refuseAccessRotation() {
	return {
		ok: false,
		status: "rejected",
		code: "HOBO_ACCESS_ROTATION_UNAVAILABLE",
		message:
			"hobo up: --rotate-access needs a local container Bindle whose approval names its access credential. Nothing was changed.",
		remediation: [
			"Check that `hobo up` runs this Bindle in local containers and not through a cloud Yard or a remote broker.",
			"Repeat the Bindle's preparation to approve its access credential, then run `hobo doctor`.",
			"Omit --rotate-access to deploy with the current credentials.",
		],
		data: { command: "up" },
	};
}

function localTtlSeconds(raw: string | undefined): number {
	const value = raw === undefined ? 3600 : Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || value > 604800)
		throw new Error(
			"HOBO_LOCAL_DEPLOYMENT_TTL_SECONDS must be an integer from 1 to 604800",
		);
	return value;
}

function refuseOtherOwner() {
	return {
		ok: false,
		status: "denied",
		code: "HOBO_UP_DENIED",
		message: "hobo up: deployment belongs to a different principal",
		remediation: ["Sign in as its owner with `hobo login`."],
		data: { command: "up" },
	};
}

function refuseSignedOutStart(remediation: readonly string[]) {
	return {
		...refuseOtherOwner(),
		message: "hobo up: this deployment was started while signed out",
		remediation,
	};
}

async function refuseUnapprovedTarget(projectDir: string, hoboHome: string) {
	const { id } = containerProjectIdentity(await realpath(projectDir));
	const approval = join(hoboHome, "local-containers", `${id}.json`);
	return {
		ok: false,
		status: "refused",
		code: "HOBO_LOCAL_APPROVAL_CHANGED",
		message:
			"hobo up skipped the hosted sign-in for the approved local containers, and the deployment target no longer matches that approval. HoBo deployed nothing.",
		remediation: [
			"Restore the approved Bindle and target, or review the changes and approve them again.",
			`To deploy without local containers, delete ${approval}. hobo up then asks you to sign in.`,
		],
		data: { command: "up" },
	};
}

async function runLocalUp(input: {
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly persistent?: boolean;
	readonly trialRuntime?: YardRuntime | undefined;
	readonly rotateAccess?: boolean;
	readonly containerHost?: LocalContainerHost | undefined;
	readonly site?: StaticSite;
	readonly start: typeof startLocalDeployment;
	readonly ownerEntries?: ((cwd: string) => OwnerStoreEntries) | undefined;
	readonly openOwnerSession?: OpenOwnerSession | undefined;
	readonly allocatePort: () => Promise<number>;
	readonly ttlSeconds?: number;
	readonly emitProgress: (message: string) => void;
	readonly onSignOutFailure?: (message: string) => void;
	readonly offer?: AuthorizedOffer | undefined;
	readonly budgetRequired: () => boolean;
	readonly workloadDigest: `sha256:${string}`;
	readonly inputsCurrent: () => Promise<boolean>;
	readonly approvedContainers?: string | undefined;
}) {
	const { projectDir, hoboHome, emitProgress } = input;
	if (input.budgetRequired()) return refuseBudgetFallback();
	if (isDefaultHome(hoboHome, process.env))
		await removeEndedTrial({
			runtime: input.trialRuntime,
			projectDir,
			hoboHome,
		}).catch(() => undefined);

	if (!(await input.inputsCurrent())) return refuseChangedInputs("before-copy");
	if (input.budgetRequired()) return refuseBudgetFallback();
	let executionProjectDir: string;
	try {
		executionProjectDir = await materializeLocalDeploymentSnapshot(
			projectDir,
			hoboHome,
			input.workloadDigest,
		);
	} catch {
		return refuseChangedInputs("copy");
	}
	const executionBoundary = input.site
		? undefined
		: await externalBoundaryRefusal(executionProjectDir, "up", {
				importModule: importApprovedBindleModule,
			});
	if (executionBoundary !== undefined) return executionBoundary;
	const executionManifest = input.site
		? null
		: await loadProjectManifest(executionProjectDir);
	if (executionManifest && manifestHostingPolicy(executionManifest).required)
		return refuseBudgetFallback();
	const siteBindle = input.site
		? await staticSiteBindle(
				projectDir,
				executionProjectDir,
				hoboHome,
				input.workloadDigest,
			)
		: undefined;
	const definition = siteBindle
		? siteBindle.definition
		: await loadApprovedBindleDefinition(executionProjectDir);
	if (definition === null) return refuseChangedInputs("load-approved-bindle");
	const executionInputsCurrent = async () => {
		try {
			return (
				(await fingerprintLocalDeployment(
					executionProjectDir,
					hoboHome,
					input.site,
				)) === input.workloadDigest
			);
		} catch {
			return false;
		}
	};
	if (!(await executionInputsCurrent()))
		return refuseChangedInputs("approved-copy-before-placement");

	const placementRequest = {
		projectDir,
		definition,
		hoboHome,
		workloadDigest: input.workloadDigest,
		emitProgress,
		localContainerHost: input.containerHost,
		...(input.offer && { consent: input.offer.consent }),
	};
	const placement = input.site
		? await resolveBindlePlacement({
				...placementRequest,
				yard: embeddedExecutionYard(
					loadBareMetalYardConfig(hoboHome)?.name ??
						DEFAULT_BARE_METAL_YARD_NAME,
					"local",
					projectDir,
					hoboHome,
				),
				selectionMode: "exact",
			})
		: await resolveEmbeddedBindlePlacement({
				...placementRequest,
				localContainersOnly: input.approvedContainers !== undefined,
			});
	if (placement.outcome === "rejected") {
		const containers = placement.containerApprovalRefused
			? await inspectLocalContainers(projectDir, hoboHome)
			: undefined;
		const mismatch = containers?.checks.imagesReady;
		if (containers)
			return {
				ok: false,
				status: "destination_blocked",
				code: "HOBO_LOCAL_DESTINATION_BLOCKED",
				message: `hobo up: ${mismatch ? "The approval does not match the current Bindle, its mounted files or its image tags." : containers.summary} HoBo changed nothing.`,
				remediation: mismatch
					? [
							"Restore the approved Bindle, mounted files and image tags, or review the changes and approve them again.",
						]
					: containers.remediation,
				data: {
					command: "up",
					projectDir,
					mode: "local",
					localContainers: containers.checks,
					brokerId: placement.brokerId,
					rejection: placement.resolution.rejection,
				},
			};
		return {
			ok: false,
			status: "broker_rejected",
			code: "HOBO_UP_BROKER_REJECTED",
			message: `hobo up: ${placement.message}`,
			...(placement.remediation
				? { remediation: [...placement.remediation] }
				: undefined),
			data: {
				command: "up",
				projectDir,
				mode: "local",
				brokerId: placement.brokerId,
				rejection: placement.resolution.rejection,
			},
		};
	}

	if (
		input.approvedContainers &&
		placement.localContainerDigest !== input.approvedContainers
	)
		return refuseUnapprovedTarget(projectDir, hoboHome);
	const refusal = input.offer?.refusePlacement(
		(placement.resolution.receipt?.placements ?? []).map((placed) => ({
			capability: placed.resourceId,
			providerId: placed.providerId,
			productId: placed.definitionId,
		})),
	);
	if (refusal) return refusal;
	if (input.site && placement.componentHost !== "local")
		return refuseChangedInputs("static-site-host");
	if (placement.workloadDigest !== input.workloadDigest)
		return refuseChangedInputs("placement-digest");
	if (!(await executionInputsCurrent()))
		return refuseChangedInputs("approved-copy-after-placement");
	emitProgress(`hobo up: ${placement.message}`);
	if (!(await input.inputsCurrent()))
		return refuseChangedInputs("source-after-placement");
	if (input.budgetRequired()) return refuseBudgetFallback();

	const digest = placement.localContainerDigest;
	if (input.rotateAccess && digest === undefined) return refuseAccessRotation();
	if (
		digest !== undefined &&
		(placement.componentHost !== "oci" || !isLocalDeploymentFingerprint(digest))
	)
		throw new Error("Invalid local container placement");
	if (digest !== undefined) {
		const { id } = containerProjectIdentity(await realpath(projectDir));
		refuseIncompleteData(hoboHome, id);
		const destination = await inspectLocalDestination(projectDir, hoboHome, {
			workerRunning: () => hasRunningWorker(projectDir),
		});
		const [blocker] = destination.plan.blockers;
		if (blocker)
			return {
				ok: false,
				status: "destination_blocked",
				code: "HOBO_LOCAL_DESTINATION_BLOCKED",
				message:
					"hobo up: this host is not ready for the Bindle. HoBo changed nothing.",
				remediation: [blocker.instruction],
				data: { command: "up", projectDir, mode: "local", destination },
			};
	}
	const observedLeaseId =
		digest === undefined ? undefined : await localDeploymentLease(projectDir);
	let signOutWarning: string | undefined;
	const resolveCredentials = async (approved: string) => {
		try {
			return await resolveLocalContainerSecrets(
				{
					projectDir,
					hoboHome,
					digest: approved,
					rotateAccess: input.rotateAccess,
					ownerEntries: input.ownerEntries?.(projectDir),
					openSession: input.openOwnerSession,
					onSignOutFailure: (message) => {
						signOutWarning = message;
						process.stderr.write(`hobo up: warning: ${message}\n`);
						input.onSignOutFailure?.(message);
					},
				},
				input.containerHost?.installed,
			);
		} catch (error) {
			if (error instanceof LocalCredentialRefusal) throw error;
			throw new Error(
				"Could not resolve local container credentials. Check the owner store and required entries.",
			);
		}
	};
	await using credentials =
		digest === undefined ? undefined : await resolveCredentials(digest);
	if (signOutWarning !== undefined)
		throw new Error(
			`The CD owner store did not confirm sign-out, so nothing was started. ${signOutWarning}`,
		);
	const continuingSetup =
		credentials?.resumedSetup === true &&
		(await declaresLocalVolumes(projectDir));
	if (continuingSetup)
		emitProgress(
			"hobo up: found saved credentials but no stored data. Continuing setup with the same credentials. If you are restoring a backup, run hobo down and restore its volumes before you use this Bindle.",
		);
	const rotation = credentials?.rotation;
	let saved = false;
	const applying = async <T>(started: Promise<T>) => {
		try {
			return await started;
		} catch (error) {
			if (!rotation || !saved) throw error;
			throw new LocalCredentialRefusal(
				"access_unapplied",
				[rotation.entry],
				error instanceof Error ? error.message : String(error),
			);
		}
	};
	const rotateAccess =
		rotation &&
		(async () => {
			const replaced = await rotation.save();
			saved = true;
			emitProgress(
				`hobo up: saved a new value for ${rotation.entry} in the CD owner store. The services start with it.`,
			);
			return replaced;
		});
	if (placement.componentHost === "local") {
		const local = await getRuntimeHost("local").ensure({
			hoboHome,
			emitProgress,
		});
		if (!local.ready)
			throw new Error("Local runtime unavailable. Run `hobo doctor`.");
	}
	const port = await input.allocatePort();
	if (!(await input.inputsCurrent()))
		return refuseChangedInputs("source-after-port");
	if (input.budgetRequired()) return refuseBudgetFallback();
	let trial: LocalTrial | undefined;
	let publicOrigin: string | undefined;
	if (digest !== undefined) {
		const plan = await loadContainerPlan(
			projectDir,
			hoboHome,
			executionProjectDir,
			definition,
		);
		if (plan.digest !== digest) throw new Error("Local approval changed");
		publicOrigin = plan.approval.publicOrigin;
		const admission = await beginLocalTrial({
			runtime: input.trialRuntime,
			hoboHome,
			plan,
		});
		if (admission.kind === "refused") return admission.refusal;
		if (admission.kind === "trial") trial = admission.trial;
	}
	const trialEndsAt =
		trial?.endsAt === undefined
			? undefined
			: new Date(trial.endsAt).toISOString();
	const trialTerms =
		trialEndsAt === undefined
			? ""
			: `This trial ends at ${trialEndsAt}: access stops, and HoBo then deletes its containers, networks, volumes and all their data. To keep it at the same address, run \`hobo claim finalize ${LOCAL_TRIAL_ITEM}\` first. HoBo charges nothing for it during or after the trial; this machine's own costs are unknown to HoBo`;
	if (trialTerms) emitProgress(`hobo up: ${trialTerms}.`);
	if (input.persistent) {
		await input.offer?.requested(LOCAL_YARD, deploymentIdFor(projectDir));
		const { receipt, reused } = await applying(
			input.start({
				projectDir,
				hoboHome,
				expectedContentFingerprint: input.workloadDigest,
				...(input.site && { staticSite: true }),
				...(digest !== undefined &&
					credentials && {
						localContainerDigest: digest,
						localContainerSecrets: credentials.secrets,
						localContainerAccess: credentials.accessSecret,
						localTrial: trial,
						rotateLocalContainerAccess: rotateAccess,
						credentialsCurrent: async (leaseId) =>
							rotation
								? leaseId === observedLeaseId
								: await credentials.current(),
					}),
				componentHost: placement.componentHost,
				port,
				ttlSeconds: input.ttlSeconds ?? 0,
				bindleName: definition.name,
				brokerId: placement.brokerId,
				campId: placement.campId,
				providerId: placement.providerId,
				onPhase: (phase) => emitProgress(`hobo up: ${phase}`),
			}),
		);
		if (input.offer)
			await recordSettled(
				input.offer,
				LOCAL_YARD,
				receipt.leaseId,
				"confirmed",
				emitProgress,
			);
		return {
			ok: true,
			status: "deployed",
			code: "HOBO_OK",
			message: input.site
				? `${reused ? "Reusing" : "Serving"} ${input.site.summary.files} files at ${receipt.primaryUrl} on local Yard ${placement.yardName} (HTTP ${receipt.probeStatus}). From the same folder run hobo up to refresh or hobo down to stop.`
				: `hobo up: ${reused ? "reusing" : "running"} ${definition.name} at ${receipt.primaryUrl}${publicOrigin === undefined ? "" : `. It is set to serve ${publicOrigin}, which HoBo has not checked`}${trialTerms && `. ${trialTerms}`}`,
			data: {
				command: "up",
				projectDir,
				mode: "local",
				bindleName: definition.name,
				brokerId: receipt.brokerId,
				campId: receipt.campId,
				providerId: receipt.providerId,
				componentHost: receipt.componentHost,
				primaryUrl: receipt.primaryUrl,
				...(publicOrigin !== undefined && { publicOrigin }),
				deploymentId: receipt.leaseId,
				pid: receipt.pid,
				persistent: true,
				reused,
				...(trial
					? {
							trial: { id: trial.id, endsAt: trialEndsAt ?? null },
							costAfterTrial: { hoboFeeUsd: "0", machineCosts: "unknown" },
						}
					: undefined),
				...(rotation && { rotatedEntry: rotation.entry }),
				...(continuingSetup ? { continuingSetup } : undefined),
				...(receipt.expiresAt ? { expiresAt: receipt.expiresAt } : undefined),
				probe: { status: receipt.probeStatus },
				...(input.offer && { offer: input.offer.consent }),
				...(input.site && {
					staticSite: input.site.summary,
					contentFingerprint: receipt.contentFingerprint,
					yardName: placement.yardName,
				}),
			},
		};
	}
	if (!(await executionInputsCurrent()))
		return refuseChangedInputs("approved-copy-before-serve");
	const serve = await applying(
		serveProjectOnLocalYard({
			projectDir: executionProjectDir,
			...(digest !== undefined &&
				credentials && {
					localContainers: {
						digest,
						projectDir,
						workloadDigest: input.workloadDigest,
						secrets: { ...credentials.secrets, ...(await rotateAccess?.()) },
						...(trial && { trialId: trial.id }),
					},
				}),
			definition,
			hoboHome,
			componentHost: placement.componentHost,
			port,
			emitProgress,
		}),
	);
	const primaryUrl = serve.primaryUrl;
	const exposedEndpoints = serve.exposedEndpoints;
	const serviceDiscovery = serve.serviceDiscovery;
	const probe = serve.probe;
	try {
		if (siteBindle && !(await siteBindle.check(primaryUrl)))
			throw new Error("Static site did not serve the approved index.html.");
	} finally {
		await serve.close();
	}

	return {
		ok: true,
		status: "deployed",
		code: "HOBO_OK",
		message: `hobo up: placed ${definition.name} via broker on ${placement.providerId} (camp ${placement.campId}, host ${placement.componentHost})`,
		data: {
			command: "up",
			projectDir,
			mode: "local",
			bindleName: definition.name,
			brokerId: placement.brokerId,
			campId: placement.campId,
			yardName: placement.yardName,
			providerId: placement.providerId,
			componentHost: placement.componentHost,
			placements: placement.resolution.receipt?.placements ?? [],
			...(input.offer && { offer: input.offer.consent }),
			...(input.site && {
				staticSite: input.site.summary,
				contentFingerprint: input.workloadDigest,
			}),
			primaryUrl,
			exposedEndpoints,
			serviceDiscovery,
			probe,
		},
	};
}

/** Test helper: build up command with shared mock remote broker. */
export function createBrokerAwareUpCommandWithMock(options?: {
	readonly supportsAnonymous?: boolean;
	readonly brokerUri?: string;
}) {
	const mock = createMockRemoteBrokerState({
		brokerUri: options?.brokerUri ?? "https://public.example.com",
		...(options?.supportsAnonymous !== undefined
			? { supportsAnonymous: options.supportsAnonymous }
			: undefined),
	});
	const discovery = createBrokerDiscoveryClient({
		fixed: new Map([
			[mock.discovery.issuer.replace(/\/+$/, ""), mock.discovery],
		]),
	});
	return {
		mock,
		command: createBrokerAwareUpCommand({
			mockRemote: mock,
			discovery,
		}),
	};
}

export async function deployEmbeddedService(
	input: {
		readonly projectDir: string;
		readonly hoboHome: string;
		readonly bindleName: string;
		readonly componentHost: ComponentHostKind;
		readonly workloadDigest: `sha256:${string}`;
	},
	expectedLeaseId: string | null,
) {
	const { projectDir, hoboHome, workloadDigest } = input;
	const manifest = await loadProjectManifest(projectDir);
	const requiresBudget = Boolean(
		manifest && manifestHostingPolicy(manifest).required,
	);
	let lease: { leaseId: string; primaryUrl: string } | undefined;
	const result = await runLocalUp({
		projectDir,
		hoboHome,
		workloadDigest,
		persistent: true,
		budgetRequired: () => requiresBudget,
		inputsCurrent: async () =>
			(await fingerprintLocalDeployment(projectDir, hoboHome)) ===
			workloadDigest,
		allocatePort: systemAssignedPort,
		emitProgress: () => {},
		start: async (launch) => {
			if (
				launch.bindleName !== input.bindleName ||
				launch.componentHost !== input.componentHost
			)
				throw new Error(
					"Local placement did not match the mapped Bindle and runtime",
				);
			const result = await startLocalDeployment({ ...launch, expectedLeaseId });
			lease = {
				leaseId: result.receipt.leaseId,
				primaryUrl: result.receipt.primaryUrl,
			};
			return result;
		},
	});
	if (!lease || !result.ok)
		throw new Error(
			[
				result.message,
				...("remediation" in result ? (result.remediation ?? []) : []),
			].join(" "),
		);
	return lease;
}
