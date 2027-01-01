import type { DeviceClock } from "@hobo/cd";
import {
	ciProjectDir,
	hoboToolsDir,
	infisicalOwnerSession,
	machineRunner,
	type OwnerChannel,
	type OwnerStoreDeps,
	openInBrowser,
	prepareGithubConnection,
	whichOnPath,
} from "@hobo/ci-cli";
import type { VerbName } from "@hobo/cli-shell";
import { AWS_REGION_JURISDICTIONS, createAwsProvider } from "@hobo/cloud-aws";
import { createDigitalOceanProvider } from "@hobo/cloud-digitalocean";
import { createHetznerProvider } from "@hobo/cloud-hetzner";
import { createHostingerProvider } from "@hobo/cloud-hostinger";
import { createLakebedProvider } from "@hobo/cloud-lakebed";
import {
	type CommandModule,
	compileProjectManifest,
	createBuildCommand,
	createCollectCommand,
	createDevCommand,
	createDownCommand,
	createHoboCli,
	createLifecycleFamilyCommand,
	createPlanCommand,
	type DevRuntime,
	type HoboCli,
	type VerbCommands,
	type YardRuntime,
} from "@hobo/commands";
import type { SharedHostingBudgetAuthority } from "@hobo/control-plane";
import { UNKNOWN_EXECUTION } from "@hobo/core/execution-evidence-schemas";
import { createBlacksmithCatalogEntry } from "@hobo/runners-blacksmith";
import { createDepotCatalogEntry } from "@hobo/runners-depot";
import { createGithubRunnerCatalogEntry } from "@hobo/runners-github";
import {
	REGION_JURISDICTIONS,
	type RegionJurisdictionCatalog,
	withRegionJurisdictions,
} from "@hobo-labs/core";
import { createAzureProvider } from "@hobo-labs/platform-sdk/providers/azure";
import {
	createGcpProvider,
	GCP_REGION_JURISDICTIONS,
} from "@hobo-labs/platform-sdk/providers/gcp";
import { createKubernetesProvider } from "@hobo-labs/platform-sdk/runtimes/kubernetes";
import type { CollectionTarget } from "@hobo-labs/sdk";
import {
	createAddCommand,
	installableProvidersFor,
	registerInstallable,
} from "./add-command.js";
import { normalizeComponentHostKind } from "./bare-metal-yard.js";
import {
	type CdMcpDelegation,
	createCdAgentHost,
} from "./cd-mcp-delegation.js";
import { isCdReleaseCommand } from "./cd-release-command.js";
import type { CdReleaseClient } from "./cd-release-session.js";
import { CI_HELP } from "./ci-help.js";
import type { DeploymentRecords } from "./deployment-records.js";
import {
	deploymentRecordSources,
	openDeploymentRecords,
} from "./deployment-records-adapter.js";
import { composedExecution, LIVE_EXECUTION } from "./execution.js";
import { familyProjectResolver } from "./family-projects.js";
import type { createProductionHostingExecution } from "./hosting-execution.js";
import { lazyCommand } from "./lazy-command.js";
import { previewLocalUp, upRunsHere } from "./local-definition.js";
import { createLocalDeploymentDownCommand } from "./local-deployment.js";
import { createLocalProvider } from "./local-provider.js";
import { isUnattended } from "./operational-session.js";
import type { OperationsSession } from "./operations.js";
import type { OwnerStoreSessions } from "./owner-store-session.js";
import {
	createDefaultYardRuntime,
	deployEnvironment,
	resolveProjectCollectionTarget,
	resolveProjectDevRuntime,
	toRegistrableProvider,
} from "./platform/compose.js";
import { guardProjectPlace } from "./project-place.js";
import { createProviderCeremonyUp } from "./provider-ceremony.js";
import type { RelayOwnerSessions } from "./relay-owner-session.js";
import type { CaptureRelayWriter } from "./relay-writer-capture.js";
import {
	createRuntimeInstallableFactory,
	RUNTIME_INSTALL_IDS,
} from "./runtime-catalog.js";
import { createSecretStoreProvider } from "./secret-store-providers.js";
import type { ControlMounts } from "./serve-control-command.js";

// For an entry point that composes this CLI in its own process (a shell that
// loads this module from another package): the directories the
// composition owns are removed on SIGTERM, SIGHUP, SIGINT and SIGQUIT too. A
// no-op in a worker thread; a library never calls it.
export { removeOwnedDirsOnSignals } from "./owned-temp-dir.js";

export interface ComposedHoboCliOptions {
	readonly operations?: OperationsSession;
	readonly controlMounts?: ControlMounts;
	readonly delegatedCd?: CdMcpDelegation;
	readonly cdAgentId?: string;
	readonly cdOperator?: Pick<CdReleaseClient, "credentials" | "fetch">;
	readonly regionJurisdictions?: RegionJurisdictionCatalog;
	/**
	 * How a ceremony reaches an owner who is not at this machine (the HoBo MCP
	 * server's channel); without it, a remote run says where to run instead.
	 */
	readonly ownerChannel?: OwnerChannel;
	readonly ownerAbsent?: boolean;
	readonly ownerSession?: Pick<
		OwnerStoreSessions,
		"credentials" | "status" | "entries" | "agentVault" | "reuseCdStore"
	>;
	readonly relaySessions?: RelayOwnerSessions;
	readonly doctorHost?: import("./doctor-assistance.js").DoctorHost;
	readonly ownerStoreCheck?: import("./doctor-command.js").DoctorCommandDeps["ownerStoreCheck"];
	readonly ciAgentHost?: import("./ci-serve.js").CiAgentHost;
	readonly trialResourceRemovers?: import("./trial-sweep.js").TrialSweepInput["removers"];
	readonly hostOwnsTrialStore?: boolean;
	/**
	 * The clock steps that wait on a provider use (the Vercel device grant's
	 * polling, RFC 8628): the system's by default; a spec drives it virtually.
	 */
	readonly clock?: DeviceClock;
	readonly retrySleep?: (ms: number) => Promise<void>;
	/** The production host supplies trusted financial and provider wiring. */
	readonly hosting?: {
		readonly budgetId: string;
		readonly authority: SharedHostingBudgetAuthority;
		readonly supervisor: ReturnType<typeof createProductionHostingExecution>;
	};
	// Override the default local/mocked YardRuntime shared across plan/up/down.
	// Injecting one lets a caller (e.g. a test) hold the runtime so it can close
	// `runtime.store` afterward.
	readonly yardRuntime?: YardRuntime;
	/** Binaries set this even when injecting the assembled production runtime. */
	readonly requireRealExecution?: boolean;
	readonly approvedContainers?: `sha256:${string}`;
	/** Host transport injection for agent-principal discovery and TLS trust. */
	readonly authMdFetch?: typeof fetch;
	// Override the default offline DevRuntime `hobo dev` boots.
	readonly devRuntime?: DevRuntime;
	// Override the default `hobo collect` target.
	readonly collectionTarget?: CollectionTarget;
}

// The composed `hobo` CLI. It reuses `createHoboCli` from @hobo/cli and injects
// the DEFAULT runtimes into the command factories that would otherwise fall back
// to shell stubs when un-injected. ONE YardRuntime is shared across plan/up/down
// so `up` then `down` operate on the same event store. `login`/`new`/`build`/
// `codegen` keep @hobo/cli's defaults — they already work un-injected.
// Default-provider catalog entries (M1+ adapter slices): each real provider
// registers itself as `hobo add`-able here at the composition root, keeping
// add-command free of adapter imports. Approval semantics stay with HOBO-710
// (`hobo add aws` registers + approves; `--hold` defers approval).
registerInstallable("aws", () => toRegistrableProvider(createAwsProvider()));
registerInstallable("azure", () =>
	toRegistrableProvider(createAzureProvider()),
);
registerInstallable("gcp", () => toRegistrableProvider(createGcpProvider()));
registerInstallable("digitalocean", () =>
	toRegistrableProvider(createDigitalOceanProvider()),
);
// Hetzner declares two capability ports rather than six, and Hostinger two as
// well: neither sells a managed database, cache or queue (Hostinger's MySQL
// aside), so Matching answers `none` for the rest instead of a near-miss.
registerInstallable("hetzner", () =>
	toRegistrableProvider(createHetznerProvider()),
);
registerInstallable("hostinger", () =>
	toRegistrableProvider(createHostingerProvider()),
);
// The cluster provider: `hobo add kubernetes` registers the compute port a
// Deployment satisfies. Everything else a cluster can host arrives through
// operators, which this adapter does not install or claim.
registerInstallable("kubernetes", () =>
	toRegistrableProvider(createKubernetesProvider()),
);
// The competitor deploy target registers HELD by default (ADR-0127): a second
// `hobo add lakebed` records the explicit approval.
registerInstallable(
	"lakebed",
	() => toRegistrableProvider(createLakebedProvider()),
	{ defaultHold: true },
);
// The GitHub Actions execution-host adapter (M3): both `hobo:runner` and
// `hobo:build-machine` ports register from one catalog entry so the
// Dispatcher can cost-route jobs/builds across registered hosts (ADR-0071).
registerInstallable("runner-github", () => createGithubRunnerCatalogEntry());
// The Blacksmith fast-runner sibling: same job model, cheaper runs-on
// substrate — registering both gives the Dispatcher a real price choice.
registerInstallable("runner-blacksmith", () => createBlacksmithCatalogEntry());
// The Depot remote-build specialist: shared-cache economics make its warm
// builds competitive with "free" cold options (HOBO-720).
registerInstallable("runner-depot", () => createDepotCatalogEntry());
// The owner's secret stores serve the `secretRef` port with references only,
// each in a Yard of its own: `hobo add infisical | bitwarden | 1password`.
registerInstallable("infisical", () => createSecretStoreProvider("infisical"));
registerInstallable("bitwarden", () => createSecretStoreProvider("bitwarden"));
registerInstallable("1password", () => createSecretStoreProvider("1password"));
registerInstallable("local", () => createLocalProvider());
// Camp component-host runtimes (installable; broker hard-fails when missing).
for (const id of RUNTIME_INSTALL_IDS) {
	registerInstallable(id, createRuntimeInstallableFactory(id));
}

export function ownerForFamily(
	owner: OwnerChannel | undefined,
	family: "ci" | "cd",
	cwd: string,
): OwnerChannel | undefined {
	if (!owner) return undefined;
	if (owner.bindScope) return owner.bindScope(family, cwd);
	const scoped = owner.forScope?.(family, cwd) ?? owner;
	return {
		...scoped,
		...(owner.vaultFor ? { vault: owner.vaultFor(family, cwd) } : undefined),
		...(owner.storeSettingsFor
			? { storeSettings: owner.storeSettingsFor(family, cwd) }
			: undefined),
	};
}

export function ownerPreparation(
	ownerChannel: OwnerChannel | undefined,
): Pick<OwnerStoreDeps, "ownerChannel" | "locator"> {
	if (!ownerChannel) return {};
	const locator = ownerChannel.storeSettings;
	return locator ? { ownerChannel, locator } : { ownerChannel };
}

export function createComposedHoboCli(
	options: ComposedHoboCliOptions = {},
): HoboCli &
	Readonly<{
		delegatedCd?: ReturnType<typeof createCdAgentHost>;
		deploymentRecords: DeploymentRecords;
	}> {
	const baseRuntime = options.yardRuntime ?? createDefaultYardRuntime();
	const runtime: YardRuntime = options.hosting
		? {
				...baseRuntime,
				hostingBudgetAuthority: options.hosting.authority,
				defaultHostingBudgetId: options.hosting.budgetId,
				hostingBudgetRequired: true,
				hostingExecution: options.hosting.supervisor.execution,
			}
		: baseRuntime;
	const deploymentRecords = openDeploymentRecords({ store: runtime.store });
	const explicitFixture =
		options.yardRuntime !== undefined && options.requireRealExecution !== true;
	const unattended = !explicitFixture && isUnattended(process.env);
	const deployEnv = deployEnvironment();
	const cloudConfigured =
		runtime.hostingBudgetRequired === true ||
		deployEnv.HOBO_PULUMI_LIVE === "1" ||
		Boolean(
			(deployEnv.CLOUDFLARE_API_TOKEN && deployEnv.CLOUDFLARE_ACCOUNT_ID) ||
				deployEnv.VERCEL_TOKEN,
		);
	const { approvedContainers } = options;
	const deployRuntime =
		approvedContainers === undefined &&
		(explicitFixture || cloudConfigured || runtime.deployment.kind === "cd")
			? runtime
			: undefined;
	const execution = composedExecution({
		approvedContainers: approvedContainers !== undefined,
		live: cloudConfigured,
		delivery: runtime.deployment.kind === "cd",
		fixture: explicitFixture,
	});
	// `sandbox` and its `test` alias share one command; each run() boots its OWN
	// fresh runtime-local Camp (isolation), so no shared runtime is threaded here.
	const sandbox = lazyCommand(async () => {
		const { createSandboxCommand } = await import("./sandbox-command.js");
		return createSandboxCommand();
	});
	const containerOwner = options.ownerSession;
	const add = createAddCommand({ runtime });
	// Every infra `up` holds a ceremony for what it is missing: a resource no
	// connected provider serves opens the setup page, offers the installable
	// providers for its port, connects the chosen ones and runs up again.
	const deploy = lazyCommand<"up">(async () => {
		const { createBrokerAwareUpCommand } = await import(
			"./broker-up-command.js"
		);
		return createBrokerAwareUpCommand({
			...(approvedContainers ? { approvedContainers } : undefined),
			...(deployRuntime ? { runtime: deployRuntime, execution } : undefined),
			...(options.hostOwnsTrialStore === true
				? undefined
				: { trialRuntime: runtime }),
			offerRuntime: runtime,
			ownerAbsent: options.ownerAbsent === true,
			persistentLocal: !explicitFixture,
			unattended,
			ownershipStore: runtime.store,
			ownerEntries: containerOwner
				? (cwd) => containerOwner.entries(cwd, "cd")
				: undefined,
			server: {
				ownerFor: (cwd) => ownerForFamily(options.ownerChannel, "cd", cwd),
			},
			authMdFetch: options.authMdFetch ?? fetch,
		});
	});
	const up = approvedContainers
		? deploy
		: createProviderCeremonyUp(deploy, {
				add,
				candidates: installableProvidersFor,
			});
	const localDown = createLocalDeploymentDownCommand(
		runtime.store,
		deployRuntime
			? guardProjectPlace(
					"down",
					createDownCommand({ runtime: deployRuntime, execution }),
				)
			: undefined,
		undefined,
		undefined,
		deployRuntime?.deployment.kind === "cloud" ? deployRuntime : undefined,
	);
	const down = lazyCommand<"down">(async () => {
		const { withServerDown } = await import("./dedicated-server-command.js");
		return withServerDown(localDown, {
			ownerEntries: containerOwner
				? (cwd) => containerOwner.entries(cwd, "cd")
				: undefined,
		});
	});
	// Delivery and hosting supervisors own their own executors, so wrapping the
	// local executor cannot prove that they retain the prepared journal and store.
	const cdUnavailableResult = (action: "up" | "down") => ({
		ok: false,
		status: "unavailable",
		code: "HOBO_CD_PREPARED_PLACEMENT_UNAVAILABLE",
		message: `hobo cd ${action} cannot safely manage prepared resources with this runtime.`,
		remediation: [
			"Use a runtime that can retain the CD journal and owner store during teardown.",
		],
	});
	const cdUnavailable = (action: "up" | "down"): CommandModule<VerbName> => ({
		implemented: true,
		run: async () => cdUnavailableResult(action),
	});
	const cdDown = lazyCommand<"down">(async () => {
		if (
			!deployRuntime ||
			deployRuntime.deployment.kind === "cd" ||
			deployRuntime.hostingExecution
		)
			return createLocalDeploymentDownCommand(
				runtime.store,
				cdUnavailable("down"),
			);
		const { cdPlacementRuntime, retainPreparedOnDown } = await import(
			"./cd-placement.js"
		);
		return createLocalDeploymentDownCommand(
			runtime.store,
			guardProjectPlace(
				"down",
				createDownCommand({
					execution,
					runtime: {
						...cdPlacementRuntime(deployRuntime),
						executor: retainPreparedOnDown(deployRuntime.executor),
					},
				}),
			),
		);
	});
	// `plan` (and every `--what-if`) never opens a page, but a rejection for a
	// missing provider says which `hobo add` would satisfy each resource.
	const plan = createProviderCeremonyUp(
		createPlanCommand({
			runtime,
			...(deployRuntime
				? { execution }
				: {
						execution: UNKNOWN_EXECUTION,
						previewLocalUp: (input) => previewLocalUp(deploy, input),
					}),
		}),
		{
			add,
			candidates: installableProvidersFor,
			interactive: false,
		},
	);
	const familyOwner = (
		family: "ci" | "cd",
		cwd: string,
	): OwnerChannel | undefined =>
		ownerForFamily(options.ownerChannel, family, cwd);
	const ownerSession = options.ownerSession;
	const ci = {
		help: CI_HELP,
		...lazyCommand<"ci">(async () => {
			const { createCiCommand } = await import("./ci-command.js");
			return createCiCommand({
				...(options.ciAgentHost && { agentHost: options.ciAgentHost }),
				runtime,
				ownerFor: (cwd) => familyOwner("ci", cwd),
				ownerInfisicalSessionFor: (cwd) => {
					const ownerChannel = familyOwner("ci", cwd);
					if (!ownerChannel) return undefined;
					return async () => {
						const outcome = await infisicalOwnerSession({
							family: "ci",
							run: machineRunner(),
							which: (bin) => whichOnPath(bin),
							toolsDir: hoboToolsDir(),
							emit: () => undefined,
							interactive: false,
							owner: ownerChannel,
						});
						return outcome.kind === "session"
							? { ok: true, session: outcome.jwt }
							: outcome.kind === "refused"
								? { ok: false, code: outcome.code, message: outcome.message }
								: {
										ok: false,
										code: "HOBO_CI_INFISICAL_SIGN_IN",
										message: "Infisical's sign-in did not complete.",
									};
					};
				},
				...(ownerSession !== undefined
					? {
							get providerRelayOrigin() {
								return options.relaySessions?.held()?.origin;
							},
							ownerCredentials: (cwd: string) =>
								ownerSession.credentials(cwd, "ci"),
							fleetAgentVault: (cwd: string) =>
								ownerSession.agentVault(cwd, "ci"),
							ownerEntries: (cwd: string) => ownerSession.entries(cwd, "ci"),
						}
					: undefined),
			});
		}),
	};
	const agentHost = () =>
		options.cdAgentId === undefined
			? {}
			: {
					env: {
						...process.env,
						HOBO_AGENT_ID:
							process.env.HOBO_AGENT_ID?.trim() || options.cdAgentId,
					},
				};
	const delivery = lazyCommand(async () => {
		const { createCdDeliveryCommand } = await import(
			"./cd-delivery-command.js"
		);
		return createCdDeliveryCommand({
			remoteOwner:
				options.ownerChannel !== undefined || options.delegatedCd !== undefined,
			hosting: options.hosting?.supervisor,
			...agentHost(),
			...(options.ownerSession !== undefined
				? { credentialsFor: options.ownerSession.credentials }
				: undefined),
		});
	});

	const cli = createHoboCli({
		commands: {
			// `hobo ci up|down|plan` converge the CI project; `hobo ci status`
			// keeps inspecting the relay connection; every other subcommand is
			// the existing CI surface.
			ci: createLifecycleFamilyCommand({
				family: "ci",
				resolveProject: familyProjectResolver("ci", ciProjectDir()),
				up,
				down,
				// GitHub first: the App and its credentials in the owner's secret
				// store, via the generative connect page (idempotent).
				// The machine: install and run the chosen store's CLI.
				prepare: (input) => {
					const ciOwner = familyOwner("ci", input.run.context.cwd);
					return prepareGithubConnection(input, {
						runCommand: machineRunner(),
						cwd: input.run.context.cwd,
						...ownerPreparation(ciOwner),
						...(options.clock !== undefined
							? { now: options.clock.now, sleep: options.clock.sleep }
							: undefined),
						...(options.retrySleep !== undefined
							? { retrySleep: options.retrySleep }
							: undefined),
						which: (bin) => whichOnPath(bin),
					});
				},
				// The relay is placed through its own Yards (the Vercel project
				// hobo-ci and the Yards its junction joins), and `up` delivers it.
				plan: lazyCommand<"plan">(async () => {
					const { createCiRelayPlanCommand } = await import("./ci-up-relay.js");
					return createCiRelayPlanCommand(runtime, plan);
				}),
				upWith: (credentials) => ({
					implemented: true,
					run: async (input) => {
						const { createCiRelayUpCommand } = await import("./ci-up-relay.js");
						const cdOwner = familyOwner("cd", input.context.cwd);
						const relayUpDeps: Parameters<typeof createCiRelayUpCommand>[2] = {
							...(ownerSession !== undefined
								? {
										owner: {
											credentials: (cwd: string) =>
												ownerSession.credentials(cwd, "ci"),
											channel: (cwd: string) => familyOwner("ci", cwd),
											entries: (cwd: string) => ownerSession.entries(cwd, "ci"),
										},
									}
								: undefined),
							...(cdOwner?.vault ? { ownerSession: cdOwner.vault } : undefined),
							...(cdOwner?.storeSettings
								? { ownerSettings: cdOwner.storeSettings }
								: undefined),
						};
						return createCiRelayUpCommand(credentials, up, relayUpDeps).run(
							input,
						);
					},
				}),
				fallback: ci,
			}),
			cd: lazyCommand<"cd">(async () => {
				const [
					{ cdProjectDir, prepareVercelConnection },
					{ createBrokerAwareUpCommand },
					{
						createCdLifecycleCommand,
						createCdPlanCommand,
						createCdVercelUpCommand,
					},
				] = await Promise.all([
					import("@hobo/cd"),
					import("./broker-up-command.js"),
					import("./cd-placement.js"),
				]);
				return createCdLifecycleCommand({
					family: "cd",
					resolveProject: familyProjectResolver("cd", cdProjectDir()),
					up,
					down: cdDown,
					// The journal and config are placed on the Yards cd up makes for
					// them (the journal's fleet, the owner's config service).
					plan: createCdPlanCommand(runtime, (placed) =>
						createProviderCeremonyUp(
							createPlanCommand({ runtime: placed, execution: LIVE_EXECUTION }),
							{
								add,
								candidates: installableProvidersFor,
								interactive: false,
							},
						),
					),
					// Vercel first, then converge through the Vercel provider junction:
					// the same journal, registry and actor host (one writer), with an
					// executor whose IaC provider deploys with the junction's token,
					// resolved from the owner's secret store for this run only.
					// hobo cd up also provisions the CD journal's fleet.
					upUnavailable: () =>
						runtime.deployment.kind === "cd" || runtime.hostingExecution
							? cdUnavailableResult("up")
							: undefined,
					prepare: async (input) => {
						const cwd = input.run.context.cwd;
						const shared = await ownerSession?.reuseCdStore?.(cwd);
						if (shared && shared.status !== "established") {
							return {
								kind: "refused",
								result: {
									ok: false,
									status: "needs-connection",
									code:
										shared.status === "sign-in-needed"
											? shared.code
											: "HOBO_CD_STORE_CHOICE",
									message: "The connected owner store is unavailable for CD.",
									remediation: [
										"Check the connected store or select a separate CD store with choose_secret_store.",
									],
									data: { command: "cd", connection: "vercel" },
								},
							};
						}
						const cdOwner = familyOwner("cd", cwd);
						return prepareVercelConnection(input, {
							journalProvisioners: (
								await import("./cd-journal-provisioners.js")
							).defaultJournalProvisioners(),
							runCommand: machineRunner(),
							cwd: input.run.context.cwd,
							...ownerPreparation(cdOwner),
							...(options.clock !== undefined
								? { now: options.clock.now, sleep: options.clock.sleep }
								: undefined),
							...(options.retrySleep !== undefined
								? { retrySleep: options.retrySleep }
								: undefined),
							which: (bin) => whichOnPath(bin),
						});
					},
					upWith: (credentials, revision) =>
						runtime.deployment.kind === "cd" || runtime.hostingExecution
							? cdUnavailable("up")
							: createCdVercelUpCommand({
									credentials,
									runtime,
									revision,
									upWith: (placed) =>
										createBrokerAwareUpCommand({
											runtime: placed,
											execution: LIVE_EXECUTION,
											persistentLocal: !explicitFixture,
											unattended,
											ownershipStore: runtime.store,
											ownerAbsent: options.ownerAbsent === true,
											authMdFetch: options.authMdFetch ?? fetch,
										}),
								}),
					fallback: delivery,
				});
			}),
			fleet: lazyCommand(async () => {
				const [{ createFleetCommand }, { createFleetRuntime }] =
					await Promise.all([
						import("./fleet-command.js"),
						import("./fleet-runtime.js"),
					]);
				return createFleetCommand((progress) =>
					createFleetRuntime({ env: process.env, progress }),
				);
			}),
			build: createBuildCommand({ requireRealComponentize: true }),
			// Local loop: open the Yard, place the Bindle into a Camp, run the Camp's
			// component host (services__* + bindle env + external-only TCP).
			dev: createDevCommand(
				options.devRuntime !== undefined
					? { runtime: options.devRuntime }
					: {
							resolveRuntime: resolveProjectDevRuntime,
							serveProject: async ({ projectDir, port, emitProgress }) => {
								const hostEnv = process.env.HOBO_YARD_HOST;
								const { serveProjectOnLocalYard } = await import(
									"./wasm-host.js"
								);
								const serve = await serveProjectOnLocalYard({
									projectDir,
									...(port !== undefined ? { port } : undefined),
									...(hostEnv !== undefined
										? { componentHost: normalizeComponentHostKind(hostEnv) }
										: undefined),
									emitProgress,
								});
								return {
									primaryUrl: serve.primaryUrl,
									bindleName: serve.bindleName,
									campId: serve.campId,
									yardName: serve.yard.name,
									providerId: serve.yard.providerId,
									endpoints: serve.endpoints,
									exposedEndpoints: serve.exposedEndpoints,
									serviceDiscovery: serve.serviceDiscovery,
									bindleEnv: serve.bindleEnv,
									...(serve.namedEndpoints !== undefined
										? { namedEndpoints: serve.namedEndpoints }
										: undefined),
									...(serve.primaryNamedUrl !== undefined
										? { primaryNamedUrl: serve.primaryNamedUrl }
										: undefined),
									probe: serve.probe,
									close: serve.close,
									waitUntilStopped: serve.waitUntilStopped,
									componentHost: serve.componentHost,
								};
							},
						},
			),
			collect: createCollectCommand(
				options.collectionTarget !== undefined
					? { target: options.collectionTarget }
					: { resolveTarget: resolveProjectCollectionTarget },
			),
			plan,
			up,
			// Identity plane: persist profile + optional default broker association.
			// The composition root injects the platform fetch — the login/grant
			// modules never reach for the global, so tests drive them offline.
			login: lazyCommand(async () => {
				const [{ createBrokerAwareLoginCommand }, { ownerStoreAlchemyAuth }] =
					await Promise.all([
						import("./login-command.js"),
						import("./alchemy-auth-custody.js"),
					]);
				return createBrokerAwareLoginCommand({
					fetchImpl: fetch,
					...(ownerSession !== undefined
						? {
								alchemyAuth: (cwd: string) =>
									ownerStoreAlchemyAuth(ownerSession, cwd),
							}
						: undefined),
					...(options.ownerChannel !== undefined
						? { relay: "owner-channel" as const }
						: options.relaySessions !== undefined
							? {
									relay: {
										sessions: options.relaySessions,
										...(process.stderr.isTTY
											? {
													openBrowser: openInBrowser,
													captureWriter: async (
														input: Parameters<CaptureRelayWriter>[0],
													) =>
														(
															await import("./relay-writer-capture.js")
														).captureRelayWriter(input),
												}
											: undefined),
									},
									privateProgress: (message: string) =>
										process.stderr.write(`${message}\n`),
								}
							: undefined),
				});
			}),
			// Durable Connections: authorize once, mint short-lived tokens thereafter.
			connection: lazyCommand(async () => {
				const { createConnectionCommand } = await import(
					"./connection-command.js"
				);
				return createConnectionCommand();
			}),
			// Continuous identity migration observe surface (Matching/policy-driven; zero Bindle config).
			identity: lazyCommand(async () => {
				const [{ createAuthMdIdentityCommand }, { createIdentityCommand }] =
					await Promise.all([
						import("./auth-md-command.js"),
						import("./identity-command.js"),
					]);
				return createAuthMdIdentityCommand({
					fallback: createIdentityCommand(),
					fetchImpl: options.authMdFetch ?? fetch,
					store: runtime.store,
				});
			}),
			// Continuous migration Trails observe surface (identity hands-off + app-authored recipes).
			trails: lazyCommand(async () => {
				const { createTrailsCommand } = await import("./trails-command.js");
				return createTrailsCommand();
			}),
			// Elevated / cross-env access request + break-glass (short-lived capability).
			access: lazyCommand(async () => {
				const { createAccessCommand } = await import("./access-command.js");
				return createAccessCommand(
					options.operations ? { operations: options.operations } : undefined,
				);
			}),
			// OpenFeature flags + canary/experiment observe (Harness ADR-0083).
			feature: lazyCommand(async () => {
				const { createFeatureCommand } = await import("./feature-command.js");
				return createFeatureCommand();
			}),
			// Continuous delivery observe / rollback (attested apply plane).
			// CD failure disposition (A2H default / sandboxed self-heal).
			incident: lazyCommand(async () => {
				const { createIncidentCommand } = await import("./incident-command.js");
				return createIncidentCommand(agentHost());
			}),
			down,
			doctor: lazyCommand(async () => {
				const { createDoctorCommand } = await import("./doctor-command.js");
				return createDoctorCommand({
					...(options.doctorHost && { doctorHost: options.doctorHost }),
					...(options.ownerSession && {
						ownerSession: options.ownerSession.status,
						...(options.ownerStoreCheck && {
							ownerStoreCheck: options.ownerStoreCheck,
						}),
					}),
				});
			}),
			messaging: lazyCommand(async () => {
				const { createMessagingCommand } = await import(
					"./messaging-command.js"
				);
				return createMessagingCommand();
			}),
			verify: lazyCommand(async () => {
				const { createVerifyCommand } = await import("./verify-command.js");
				return createVerifyCommand();
			}),
			"can-deploy": lazyCommand(async () => {
				const { createCanDeployCommand } = await import(
					"./can-deploy-command.js"
				);
				return createCanDeployCommand({
					async checkConfiguration(cwd) {
						const { checkRelayDeployment } = await import(
							"./ci-relay-preflight.js"
						);
						return checkRelayDeployment(
							cwd,
							() => {
								options.ownerChannel
									?.storeSettingsFor?.("ci", cwd)
									.assertCurrent?.();
								return ownerSession?.entries(cwd, "ci");
							},
							() => ownerSession?.credentials(cwd, "ci"),
						);
					},
				});
			}),
			// The broker (the Conductor) resolves against the same live,
			// approval-gated registry the Planner matches over.
			broker: lazyCommand(async () => {
				const { createBrokerCommand } = await import("./broker-command.js");
				return createBrokerCommand({
					catalog: runtime.registry,
					releases: runtime.store,
					ownerAbsent: options.ownerAbsent === true,
				});
			}),
			// Station occupancy setup/ops (main control-plane setup path; not lifecycle).
			station: lazyCommand(async () => {
				const { createStationCommand } = await import("./station-command.js");
				return createStationCommand();
			}),
			// Session Replay (DOM/session reconstruction; distinct from event-log replay).
			replay: lazyCommand(async () => {
				const { createReplayCommand } = await import("./replay-command.js");
				return createReplayCommand();
			}),
			serve: lazyCommand(async () => {
				const { createServeControlCommand } = await import(
					"./serve-control-command.js"
				);
				return createServeControlCommand({
					...(options.controlMounts && {
						controlMounts: options.controlMounts,
					}),
					deployments: runtime.store,
					teardownRuntime: deployRuntime,
					ownerEntries: containerOwner
						? (cwd) => containerOwner.entries(cwd, "cd")
						: undefined,
					hostOwnsTrialStore: options.hostOwnsTrialStore === true,
					trialRuntime:
						options.hostOwnsTrialStore === true ? undefined : runtime,
					trialOf: async (projectDir) => {
						const { readLocalTrial } = await import("./local-trial.js");
						return readLocalTrial(
							options.hostOwnsTrialStore === true ? undefined : runtime,
							projectDir,
							Date.now(),
						);
					},
					sweepTrials: async (signal, report) => {
						const [{ sweepTrials }, { localTrialRemovers }] = await Promise.all(
							[import("./trial-sweep.js"), import("./local-trial.js")],
						);
						return sweepTrials({
							runtime,
							now: Date.now,
							signal,
							report,
							removers: {
								...localTrialRemovers(runtime),
								...options.trialResourceRemovers,
							},
						});
					},
				});
			}),
			status: lazyCommand(async () => {
				const [{ createStatusCommand }, { withServerStatus }] =
					await Promise.all([
						import("./status-command.js"),
						import("./dedicated-server-command.js"),
					]);
				return withServerStatus(
					createStatusCommand({
						sources: deploymentRecordSources({ store: runtime.store }),
					}),
				);
			}),
			inspect: lazyCommand(async () => {
				const { createInspectCommand } = await import("./inspect-command.js");
				return createInspectCommand({ records: deploymentRecords });
			}),
			drift: lazyCommand(async () => {
				const { createDriftCommand } = await import("./drift-command.js");
				return createDriftCommand({ runtime, records: deploymentRecords });
			}),
			attest: lazyCommand(async () => {
				const { createAttestCommand } = await import("./attest-command.js");
				return createAttestCommand({ runtime });
			}),
			claim: lazyCommand(async () => {
				const [
					{ createClaimCommand },
					{ secretStoreOwnershipVerifier },
					{ localTrialVerifier, LOCAL_TRIAL_PROVIDER },
				] = await Promise.all([
					import("./claim-command.js"),
					import("./ci-secret-store.js"),
					import("./local-trial.js"),
				]);
				const verifyStore = secretStoreOwnershipVerifier({ env: process.env });
				const verifyTrial = localTrialVerifier({ env: process.env, runtime });
				return createClaimCommand({
					runtime,
					ownerAbsent: options.ownerAbsent === true,
					fetchImpl: options.authMdFetch ?? fetch,
					// `hobo claim finalize secret-store` (ADR-0179 amendment).
					verifyOwnership: (input) =>
						input.item.providerId === LOCAL_TRIAL_PROVIDER
							? verifyTrial(input)
							: verifyStore(input),
				});
			}),
			// Anonymous-to-owned: what HoBo can deploy before a provider login,
			// and the proposal a human consents to before anything is created.
			recipes: lazyCommand(async () => {
				const { createRecipesCommand } = await import("./recipes-command.js");
				return createRecipesCommand({ runtime });
			}),
			offer: lazyCommand(async () => {
				const { createOfferCommand } = await import("./offer-command.js");
				return createOfferCommand({
					runtime,
					...(!deployRuntime &&
						upRunsHere() && { loadManifest: compileProjectManifest }),
					ownerAbsent: options.ownerAbsent === true,
				});
			}),
			registry: lazyCommand(async () => {
				const { createRegistryCommand } = await import("./registry-command.js");
				return createRegistryCommand({ runtime });
			}),
			add,
			import: lazyCommand(async () => {
				const { createImportCommand } = await import("./import-command.js");
				return guardProjectPlace("import", createImportCommand({ runtime }));
			}),
			generate: lazyCommand(async () => {
				const { createGenerateCommand } = await import("./generate-command.js");
				return createGenerateCommand({ runtime });
			}),
			derivative: lazyCommand(async () => {
				const { createDerivativeCommand } = await import(
					"./derivative-command.js"
				);
				return createDerivativeCommand({ runtime });
			}),
			logs: lazyCommand(async () => {
				const { createLogsCommand } = await import("./logs-command.js");
				return createLogsCommand();
			}),
			runbook: lazyCommand(async () => {
				const { createRunbookCommand } = await import("./runbook-command.js");
				return createRunbookCommand({
					runtime,
					cliFactory: (yardRuntime) =>
						createComposedHoboCli({
							yardRuntime,
							ownerAbsent: true,
						}),
				});
			}),
			erase: lazyCommand(async () => {
				const { createEraseCommand } = await import("./erase-command.js");
				return guardProjectPlace("erase", createEraseCommand({ runtime }));
			}),
			sandbox,
			test: sandbox,
		} satisfies VerbCommands,
	});
	const catalog = Object.freeze({
		...REGION_JURISDICTIONS,
		...AWS_REGION_JURISDICTIONS,
		...GCP_REGION_JURISDICTIONS,
		...options.regionJurisdictions,
	});
	return {
		deploymentRecords,
		...(options.delegatedCd
			? { delegatedCd: createCdAgentHost(options.delegatedCd) }
			: undefined),
		async run(argv, runOptions) {
			if (argv[0] === "cd" && isCdReleaseCommand(argv.slice(1))) {
				const { runCdReleaseCommand } = await import("./cd-release-cli.js");
				const cwd = runOptions?.cwd ?? process.cwd();
				return runCdReleaseCommand(argv.slice(1), {
					cwd,
					env: runOptions?.env ?? process.env,
					...(ownerSession
						? { credentials: ownerSession.credentials(cwd, "cd") }
						: undefined),
					...options.cdOperator,
				});
			}
			return withRegionJurisdictions(catalog, () => cli.run(argv, runOptions));
		},
		dispatchCommand: (...args) =>
			withRegionJurisdictions(catalog, () => cli.dispatchCommand(...args)),
	};
}
