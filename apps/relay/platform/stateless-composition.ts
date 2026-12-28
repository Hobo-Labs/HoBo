import { createHash, createPrivateKey } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import {
	type Configuration,
	ConfigurationStateSchema,
	parseConfiguration,
} from "@hobo/ci-core";
import { leaseRouteEvent } from "@hobo/ci-core/runner-order";
import {
	type ControlAuthenticator,
	createConnectedReadApi,
	createControlAuthenticator,
	createGithubAppTransport,
	createGithubOidcVerifier,
	createHostedControlPlane,
	createHostedRelayRuntime,
	createQueuedJobRepair,
	createRelayHandler,
	createRelayMcp,
	createRelayMcpOauth,
	createRelayOwnerLogin,
	createRouteIdentity,
	createStatelessAppOnboarding,
	createWebhookRepair,
	type GithubAppTransport,
	HostedRelay,
	type IdentityVerifier,
	isRelayMcpOauthPath,
	RELAY_OWNER_LOGIN_PREFIX,
	type RelayOwnerAccount,
	type RelaySetupWriter,
	ROUTE_PATH,
	type RouteIdentity,
	type RouteRecorder,
	recordRoute,
	relayMcpOauthResourceMetadataUrl,
	reportRelayFailure,
	routeProvider,
} from "@hobo/ci-gh-actions";
import { githubCiProviders } from "@hobo/ci-gh-actions/provider-contracts";
import {
	CacheQueuedJobRepairClaims,
	CacheRelaySessionFamilies,
	CacheRouteJournal,
	CacheWebhookRepairClaims,
	githubRelayDiscovery,
	parseProxyTokenKey,
	parseRelaySessionKey,
	RelayCacheStore,
	type RelayConfigSnapshot,
	rebuildInflight,
	rebuildLease,
} from "@hobo/ci-gh-actions/relay-cache";
import type { OneActiveTick } from "@hobo/fleet-core";
import {
	cacheOfferRateCards,
	parseCacheOffers,
} from "../config/cache-offers.js";
import {
	mcpWaitCeilingMs,
	RELAY_FUNCTION_MAX_DURATION_SECONDS,
} from "../config/function-limits.js";
import {
	type CacheFleetOptions,
	createCacheFleet,
} from "../core/cache-fleet.js";
import { bootstrap, workflow } from "../src/_generated-assets/relay-assets.js";
import {
	denyDirectSandboxEgress,
	isolatedExecutionWiring,
} from "../src/execution-wiring.js";
import {
	chooseLifecycleDriver,
	type LeaseLifecycleDriver,
} from "../src/lifecycle-driver.js";
import { createOwnerControlDelegation } from "../src/owner-control.js";
import { createRelayOwnerSignOut } from "../src/owner-sign-out.js";
import { relayOwnerAccount } from "../src/preflight.js";
import { providerLogin } from "../src/provider-login.js";
import { providerSettingsBlob } from "../src/provider-settings.js";
import {
	CacheProviderSpend,
	PROVIDER_SPEND_WAIT_MS,
	settledWithin,
} from "../src/provider-spend.js";
import { createQueueHandoffHandler } from "../src/queue-forwarding.js";
import {
	createLeaseStepScheduler,
	encodeRelayQueueMessage,
	isRepairTick,
	leaseStepKind,
	MAX_DELIVERY_BODY_BYTES,
	parseRelayQueueMessage,
	RELAY_QUEUE_TOPICS,
	type RelayQueuedDelivery,
	type RelayQueuedStep,
	type RelayQueueMessage,
	type RelayQueueSend,
	sendDelivery,
} from "../src/relay-queue.js";
import { runtimeDiagnostic } from "../src/runtime-diagnostic.js";
import {
	createSandboxComposition,
	type SandboxDrivers,
} from "../src/sandbox-composition.js";
import { createSandboxProxyQuotaHandler } from "../src/sandbox-proxy-quota.js";
import { createScheduledRepairHandler } from "../src/scheduled-repair.js";
import {
	createStrandedSweep,
	scheduleStrandedSweeps,
} from "../src/stranded-sweep.js";
import { createRelayTenantPlan } from "../src/tenant-plan.js";
import { runRepairs } from "../src/worker.js";
import {
	CacheWorkerHealth,
	type RelayWorkerStatus,
} from "../src/worker-health-cache.js";
import {
	cacheBindingEnv,
	discoverCacheBackends,
	loadCostTables,
	monthlyCommandAllowance,
	type OpenedCacheBackend,
	openCacheBackends,
} from "./cache-backend.js";
import type {
	RelayConfigSource,
	RelayRuntimeConfig,
	RelayRuntimeConfigLoader,
} from "./relay-runtime-config.js";

type Env = Readonly<Record<string, string | undefined>>;

const QUEUED_SCAN_PASSES = 9;

export type StatelessRelayLogValue =
	| string
	| number
	| boolean
	| readonly string[]
	| Readonly<Record<string, number>>;
export type StatelessRelayLogLine = Readonly<
	{ event: string } & Record<string, StatelessRelayLogValue>
>;
export type StatelessRelayLog = (line: StatelessRelayLogLine) => void;

export type StatelessRelayOptions = Readonly<{
	env: Env;
	config: RelayRuntimeConfigLoader;
	configService: RelayConfigSource["kind"];
	configStaleSince?: () => number | undefined;
	send: RelayQueueSend;
	cacheBackends?: readonly OpenedCacheBackend[];
	providerSettings?:
		| import("@hobo/ci-gh-actions").ProviderSettingsStore
		| undefined;
	cacheFleet?: Pick<
		CacheFleetOptions,
		"assignmentTtlMs" | "sealWaitMs" | "sleep" | "flushIntervalMs"
	>;
	ownerSignOut?: Readonly<{
		read: () => Promise<Readonly<Record<string, string>>>;
		write: RelaySetupWriter;
	}>;
	github?: GithubAppTransport;
	identity?: IdentityVerifier;
	routeIdentity?: RouteIdentity | undefined;
	sandboxDrivers?: SandboxDrivers;
	fetch?: typeof fetch;
	sleep?: (seconds: number) => Promise<void>;
	now?: () => string;
	log?: StatelessRelayLog;
}>;

export type StatelessRelayReadiness = Readonly<{
	ready: boolean;
	configService: boolean;
	configStale: boolean;
	cache: boolean;
	executionHost: boolean;
	workers: RelayWorkerStatus;
}>;

export type StatelessRelay = Readonly<{
	origin: string;
	handle(request: Request): Promise<Response>;
	run(message: RelayQueueMessage): Promise<void>;
	readiness(): Promise<StatelessRelayReadiness>;
	store: RelayCacheStore;
	composedFor(config: RelayRuntimeConfig): boolean;
	close(): Promise<void>;
}>;

function defaultLog(line: StatelessRelayLogLine) {
	try {
		console.info(JSON.stringify(line));
	} catch {}
}

function publicOrigin(value: string): string {
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw new Error("relay public URL must be an HTTPS origin");
	return url.origin;
}

function documentRevision(json: string): number {
	const digest = createHash("sha256").update(json).digest();
	return (digest.readUInt32BE(0) >>> 1) + 1;
}

function cacheEnvironment(env: Env): string {
	const value = env.VERCEL_ENV;
	return value === "production" ||
		value === "preview" ||
		value === "development"
		? value
		: "local";
}

export async function composeStatelessRelay(
	options: StatelessRelayOptions,
): Promise<StatelessRelay> {
	const { env } = options;
	const log = options.log ?? defaultLog;
	const now = options.now ?? (() => new Date().toISOString());
	const initial = await options.config.load();
	const origin = publicOrigin(initial.HOBO_CI_PUBLIC_URL);
	if (
		createPrivateKey(initial.HOBO_CI_GITHUB_APP_PRIVATE_KEY)
			.asymmetricKeyType !== "rsa"
	)
		throw new Error("GitHub App key must be RSA");
	const webhookSecret = initial.HOBO_CI_WEBHOOK_SECRET;
	const cronSecret = initial.CRON_SECRET;
	if (
		initial.HOBO_CI_SANDBOX_ENABLED &&
		!initial.HOBO_CI_SANDBOX_PROXY_TOKEN_KEY
	)
		throw new Error(
			"missing configuration: HOBO_CI_SANDBOX_PROXY_TOKEN_KEY (required with HOBO_CI_SANDBOX_ENABLED)",
		);

	let parsedFrom: RelayRuntimeConfig | undefined;
	let snapshot: RelayConfigSnapshot | undefined;
	let authenticator: ControlAuthenticator | undefined;
	let ownerAccount: RelayOwnerAccount | undefined;
	async function current() {
		const config = await options.config.load();
		if (config !== parsedFrom || !snapshot || !authenticator) {
			ownerAccount = relayOwnerAccount(
				config.HOBO_CI_CONTROL_TOKENS_JSON,
				config.HOBO_CI_BOOTSTRAP_ACCOUNT_ID,
			);
			const configuration: Configuration = parseConfiguration(
				config.HOBO_CI_CONFIG_JSON,
				githubCiProviders,
			);
			snapshot = {
				state: create(ConfigurationStateSchema, {
					revision: documentRevision(config.HOBO_CI_CONFIG_JSON),
					configuration,
					updatedAt: now(),
				}),
				policies: [],
			};
			authenticator = createControlAuthenticator(
				config.HOBO_CI_CONTROL_TOKENS_JSON,
			);
			parsedFrom = config;
		}
		return { snapshot, authenticator, ownerAccount };
	}
	await current();
	const configured: ControlAuthenticator = async (header) =>
		(await current()).authenticator(header);

	const bindingEnv = cacheBindingEnv(env, initial);
	const bindings = discoverCacheBackends(bindingEnv.env);
	const backends =
		options.cacheBackends ??
		(await openCacheBackends(
			bindings,
			bindingEnv.env,
			options.fetch ? { fetch: options.fetch } : {},
		));
	log({
		event: "hobo_ci_cache_fleet",
		members: backends.map((backend) => backend.binding.id),
		kinds: backends.map((backend) => backend.binding.kind),
		names: backends.flatMap((backend) => [...backend.binding.names]),
		candidates: [...bindings.candidates],
		fromConfigService: [...bindingEnv.fromConfig],
	});
	const environment = cacheEnvironment(env);
	const lifecycle = chooseLifecycleDriver(now());
	log({
		event: "hobo_ci_offer_selection",
		lifecycleDriver: lifecycle.driver,
		lifecycleConsidered: [...lifecycle.considered],
		cacheRateCards: [...cacheOfferRateCards()],
	});
	const scheduler: LeaseLifecycleDriver = createLeaseStepScheduler({
		send: options.send,
		now: () => Date.parse(now()),
	});
	const fleet = createCacheFleet({
		loadCostTables,
		backends,
		environment,
		offers: parseCacheOffers(
			initial.HOBO_CI_CACHE_OFFERS_JSON ?? env.HOBO_CI_CACHE_OFFERS_JSON,
			monthlyCommandAllowance(env),
		),
		now: () => Date.parse(now()),
		log: (line) => log(line),
		decidedBy: `relay:${env.VERCEL_DEPLOYMENT_ID ?? environment}`.replace(
			/[^A-Za-z0-9:._-]/gu,
			"-",
		),
		scheduleActivation: (delaySeconds, epoch) =>
			options.send(
				RELAY_QUEUE_TOPICS.repair,
				encodeRelayQueueMessage({
					kind: "repair",
					source: "static",
					platformSchedule: false,
				}),
				{
					delaySeconds,
					idempotencyKey: `cache-fleet-activate-${epoch}`,
					retentionSeconds: 3600,
				},
			),
		...options.cacheFleet,
	});

	const proxyTokenKey = initial.HOBO_CI_SANDBOX_PROXY_TOKEN_KEY
		? parseProxyTokenKey(
				Buffer.from(initial.HOBO_CI_SANDBOX_PROXY_TOKEN_KEY, "base64url"),
			)
		: undefined;
	const app = createGithubAppTransport({
		appId: initial.HOBO_CI_GITHUB_APP_ID,
		privateKey: initial.HOBO_CI_GITHUB_APP_PRIVATE_KEY,
		...(options.fetch !== undefined ? { fetch: options.fetch } : undefined),
	});
	const providerSpend = new CacheProviderSpend({
		state: fleet.state,
		environment,
		current: async () => ({
			configuration: (await current()).snapshot.state.configuration,
			vercelToken: parsedFrom?.VERCEL_USAGE_TOKEN,
		}),
		installationToken: (installationId) =>
			app.installationToken(installationId),
		fetch: options.fetch ?? fetch,
		now: () => Date.parse(now()),
		log,
	});
	const nowMs = () => Date.parse(now());
	const journal = new CacheRouteJournal({
		state: fleet.state,
		environment,
		nowMs,
		onUnreadable: () => log({ event: "hobo_ci_route_entry_unreadable" }),
	});
	const recorder: RouteRecorder = {
		journal,
		node: `relay:${env.VERCEL_DEPLOYMENT_ID ?? environment}`,
		nowMs,
		onFailure: (mode) => log({ event: "hobo_ci_route_record_failed", mode }),
	};
	const tenantPlan = createRelayTenantPlan({
		config: initial,
		fetch: options.fetch ?? fetch,
		nowMs,
		send: options.send,
	});
	const store = new RelayCacheStore({
		state: fleet.state,
		config: { read: async () => (await current()).snapshot },
		environment,
		nowMs,
		usage: providerSpend,
		intake: {
			enqueue: (delivery) =>
				sendDelivery(options.send, {
					deliveryId: delivery.deliveryId,
					event:
						delivery.event === "workflow_run" ? "workflow_run" : "workflow_job",
					installationId: delivery.installationId,
					repositoryId: delivery.repositoryId,
					rawBody: delivery.rawBody,
					receivedAt: delivery.receivedAt,
				}),
		},
		proxyTokenKey,
		...(tenantPlan.plan ? { plan: tenantPlan.plan } : undefined),
		onLeaseChange: (change) => scheduler.changed(change),
		onLeaseReserved: (reserved) =>
			recordRoute(recorder, "lease", ({ node }) =>
				leaseRouteEvent(reserved, node),
			),
		onDiagnostic: (event, detail) => log({ event, ...detail }),
	});

	const github = options.github ?? app;
	const routeIdentity = options.routeIdentity ?? createRouteIdentity(origin);
	const identity = options.identity ?? createGithubOidcVerifier(origin);

	const invitationExpiry = initial.HOBO_CI_INVITATION_EXPIRES_AT
		? Number(initial.HOBO_CI_INVITATION_EXPIRES_AT)
		: undefined;
	const onboarding = createStatelessAppOnboarding({
		state: fleet.state,
		environment,
		sessionKey: parseRelaySessionKey(
			Buffer.from(initial.HOBO_CI_SESSION_KEY, "base64url"),
		),
		publicOrigin: origin,
		appId: Number(initial.HOBO_CI_GITHUB_APP_ID),
		clientId: initial.HOBO_CI_GITHUB_APP_CLIENT_ID,
		clientSecret: initial.HOBO_CI_GITHUB_APP_CLIENT_SECRET,
		github,
		authenticate: configured,
		owner: {
			accountId: initial.HOBO_CI_BOOTSTRAP_ACCOUNT_ID,
			tokenSha256: initial.HOBO_CI_BOOTSTRAP_TOKEN_SHA256,
			expiresAt: invitationExpiry,
			controlToken: initial.HOBO_CI_ONBOARDING_CONTROL_TOKEN,
		},
		onVerified: (accountId, installationId) =>
			log({
				event: "hobo_ci_installation_verified",
				accountId,
				installationId,
			}),
		fetch: options.fetch ?? fetch,
		now: nowMs,
	});
	const families = new CacheRelaySessionFamilies({
		state: fleet.state,
		environment,
		sessionKey: parseRelaySessionKey(
			Buffer.from(initial.HOBO_CI_SESSION_KEY, "base64url"),
		),
		now: nowMs,
	});
	const ownerSignOut = options.ownerSignOut;
	const ownerLogin = createRelayOwnerLogin({
		publicOrigin: origin,
		clientId: initial.HOBO_CI_GITHUB_APP_CLIENT_ID,
		clientSecret: initial.HOBO_CI_GITHUB_APP_CLIENT_SECRET,
		sealingKey: Buffer.from(initial.HOBO_CI_SESSION_KEY, "base64url"),
		github,
		installationToken: (installationId) =>
			app.installationToken(installationId),
		account: async () => (await current()).ownerAccount,
		families,
		...(ownerSignOut === undefined
			? undefined
			: {
					signOutEverywhere: createRelayOwnerSignOut({
						state: fleet.state,
						environment,
						read: ownerSignOut.read,
						write: ownerSignOut.write,
						invalidate: options.config.invalidate,
						now: nowMs,
					}),
				}),
		fetch: options.fetch ?? fetch,
		now: nowMs,
	});
	const mcpOauth = createRelayMcpOauth({
		publicOrigin: origin,
		clientId: initial.HOBO_CI_GITHUB_APP_CLIENT_ID,
		clientSecret: initial.HOBO_CI_GITHUB_APP_CLIENT_SECRET,
		sealingKey: Buffer.from(initial.HOBO_CI_SESSION_KEY, "base64url"),
		ownerLogin,
		fetch: options.fetch ?? fetch,
		now: nowMs,
	});
	const authenticate: ControlAuthenticator = async (header) =>
		(await ownerLogin.authenticate(header)) ??
		(await onboarding.authenticate(header));
	const signInProviders = providerLogin(origin, ownerLogin);
	const blobId = bindingEnv.env.BLOB_STORE_ID;
	const providerSettings =
		options.providerSettings ??
		(blobId ? providerSettingsBlob(blobId, origin) : undefined);
	const delegateOwnerControl = createOwnerControlDelegation({
		publicOrigin: origin,
		resolve: onboarding.trustedBootstrapControl,
	});
	const health = new CacheWorkerHealth({
		state: fleet.state,
		environment,
		deploymentId: env.VERCEL_DEPLOYMENT_ID,
		now: nowMs,
	});
	const webhookRepair = createWebhookRepair({
		appId: initial.HOBO_CI_GITHUB_APP_ID,
		privateKey: initial.HOBO_CI_GITHUB_APP_PRIVATE_KEY,
		claims: new CacheWebhookRepairClaims({
			state: fleet.state,
			environment,
			now: nowMs,
		}),
		isAccepted: (deliveryId) => store.hasWebhook(deliveryId),
		fetch: options.fetch ?? fetch,
		now: nowMs,
	});
	const queuedClaims = new CacheQueuedJobRepairClaims({
		state: fleet.state,
		environment,
		appId: initial.HOBO_CI_GITHUB_APP_ID,
		now: nowMs,
	});
	const sandbox = createSandboxComposition({
		env: { ...initial },
		publicOrigin: origin,
		store,
		github,
		drivers: options.sandboxDrivers,
		now: options.now,
	});
	const execution = isolatedExecutionWiring(sandbox?.host);
	const discovery = githubRelayDiscovery(github, {
		bridgeWorkflow: (job) =>
			snapshot?.state.configuration?.connections.find(
				(entry) =>
					entry.repositoryId === job.repositoryId &&
					entry.installationId === job.installationId,
			)?.bridgeWorkflow || undefined,
		sandbox: async (name) => sandbox?.findSandbox(name),
	});

	const relay = async () => {
		const state = await store.configuration();
		if (!state?.configuration) throw new Error("configuration unavailable");
		return new HostedRelay({
			config: state.configuration,
			store,
			github,
			identity,
			webhookSecret,
			now,
			...execution.relay,
		});
	};
	const readApi = createConnectedReadApi({
		authenticate,
		connections: async () =>
			((await store.configuration())?.configuration?.connections ?? []).map(
				(connection) => ({
					accountId: connection.accountId,
					installationId: connection.installationId,
					repository: connection.repository,
					public: connection.publicRepositoryAcknowledged,
				}),
			),
		github,
		journal,
		nowMs,
	});
	const control = async (request: Request) => {
		if (new URL(request.url).pathname === ROUTE_PATH)
			return routeProvider(
				request,
				routeIdentity,
				github,
				providerSettings,
				async () => (await store.configuration())?.configuration,
				recorder,
				store.providerStanding,
			);
		const signed = await signInProviders(request);
		if (signed instanceof Response) return signed;
		const onboarded = await onboarding.handle(signed);
		if (onboarded) return onboarded;
		const delegated = await delegateOwnerControl(signed);
		const read = await readApi(delegated);
		if (read) return read;
		return createHostedControlPlane({
			relay: await relay(),
			store,
			github,
			authenticate,
			publicOrigin: origin,
			assets: { workflow, bootstrap },
			runtimeDiagnostic: () =>
				runtimeDiagnostic({ deploymentId: env.VERCEL_DEPLOYMENT_ID, sandbox }),
			providerSettings,
			readOnlyConfig: { configService: options.configService },
		})(delegated);
	};
	const runtime = createHostedRelayRuntime({
		store,
		github,
		identity,
		webhookSecret,
		now,
		...execution.runtime,
		control,
		onLeaseFailure: (leaseId) =>
			log({ event: "hobo_ci_lease_reconcile_failed", leaseId }),
	});

	async function readiness(): Promise<StatelessRelayReadiness> {
		const configService = await options.config.load().then(
			() => true,
			() => false,
		);
		const cacheReady = await store.ready();
		const configStale = options.configStaleSince?.() !== undefined;
		const executionHost = !!sandbox;
		const workers: RelayWorkerStatus = cacheReady
			? await health.summary().catch(() => "starting" as const)
			: "starting";
		return {
			ready:
				configService && cacheReady && executionHost && workers !== "failing",
			configService,
			configStale,
			cache: cacheReady,
			executionHost,
			workers,
		};
	}

	const mcp = createRelayMcp({
		store: {
			...store.observer(),
			retryQuarantinedWebhook: () => store.retryQuarantinedWebhook(),
		},
		relay,
		authenticate,
		ready: async () => (await readiness()).ready,
		publicOrigin: origin,
		oauthResourceMetadataUrl: relayMcpOauthResourceMetadataUrl(origin),
		sessions: "none",
		cursorSecret: webhookSecret,
		waitMaxMs: mcpWaitCeilingMs(RELAY_FUNCTION_MAX_DURATION_SECONDS),
	});
	const handler = createRelayHandler({
		application: {
			ingestWebhook: (input) => runtime.ingestWebhook(input),
			claim: (id, token) => runtime.claim(id, token),
			control: runtime.control,
			mcp: mcp.handle,
			ready: async () => (await readiness()).ready,
		},
		webhookSecret,
	});

	async function processDelivery(delivery: RelayQueuedDelivery) {
		try {
			const outcome = await runtime.processDelivery(delivery);
			log({
				event: "hobo_ci_delivery_processed",
				deliveryId: delivery.deliveryId,
				outcome: outcome.split(":")[0] ?? outcome,
			});
		} catch (error) {
			if (error instanceof SyntaxError) {
				log({
					event: "hobo_ci_webhook_quarantined",
					deliveryId: delivery.deliveryId,
				});
				return;
			}
			throw error;
		}
	}

	async function leaseStep(step: RelayQueuedStep) {
		const lease = await store.get(step.leaseId);
		if (!lease) {
			const outcome = await rebuildLease(store, discovery, step.job, now());
			log({
				event: "hobo_ci_lease_rebuild",
				leaseId: step.leaseId,
				outcome: outcome.kind,
			});
			return;
		}
		if (leaseStepKind(lease.state) !== step.step) return;
		await scheduler.next(lease, step.step, step.n);
		await runtime.step(lease, step.step);
	}

	async function fleetTick(): Promise<OneActiveTick | undefined> {
		try {
			return await fleet.tick();
		} catch (error) {
			reportRelayFailure(
				"hobo_ci_cache_fleet_tick_failed",
				{},
				error instanceof Error ? error : undefined,
			);
			return undefined;
		}
	}

	async function scanners() {
		const queuedRepair = createQueuedJobRepair({
			store,
			github,
			claims: queuedClaims,
			idleComplete: () => health.repairComplete(1),
			relay,
		});
		const evidence = {
			start: () => health.startRepair(),
			finish: (index: number, ok: boolean, startedAt: string) =>
				health.finishRepair(index, ok, startedAt),
		};
		const first = await runRepairs([webhookRepair, queuedRepair], evidence);
		let { failed, more } = first;
		for (let pass = 0; more && !failed && pass < QUEUED_SCAN_PASSES; pass++) {
			const next = await runRepairs([queuedRepair], {
				start: evidence.start,
				finish: (_index, ok, startedAt) => evidence.finish(1, ok, startedAt),
			});
			failed ||= next.failed;
			more = next.more;
		}
		await health.mark("repair", !failed).catch(() => undefined);
	}

	const sweepStranded = createStrandedSweep({
		repositories: async () =>
			(await current()).snapshot.state.configuration?.connections ?? [],
		installationToken: (installationId) =>
			app.installationToken(installationId),
		appRequest: (path) => github.appRequest(path),
		fetch: options.fetch ?? fetch,
		now: nowMs,
		sleep: options.sleep ?? ((seconds) => delay(seconds * 1000)),
		log: (line) => log({ ...line }),
		failed: (repositoryId, error) =>
			reportRelayFailure(
				"hobo_ci_stranded_sweep_failed",
				{ repositoryId },
				error,
			),
	});

	async function queueStrandedSweeps() {
		try {
			await scheduleStrandedSweeps(options.send, nowMs());
		} catch (error) {
			reportRelayFailure(
				"hobo_ci_stranded_sweep_schedule_failed",
				{},
				error instanceof Error ? error : undefined,
			);
		}
	}

	async function repair() {
		try {
			const rebuilt = await rebuildInflight(store, discovery, github, now());
			if (rebuilt.accounts.length > 0)
				log({
					event: "hobo_ci_rebuild_pass",
					accounts: rebuilt.accounts.length,
					marked: rebuilt.marked.length,
					outcomes: rebuilt.outcomes,
				});
		} catch (error) {
			reportRelayFailure(
				"hobo_ci_rebuild_pass_failed",
				{},
				error instanceof Error ? error : undefined,
			);
		}
		await scanners();
		const refreshed = providerSpend.refresh();
		await settledWithin(refreshed, PROVIDER_SPEND_WAIT_MS);
		await Promise.all([runtime.tick({ maxDeliveries: 0 }), refreshed]);
	}

	async function run(message: RelayQueueMessage): Promise<void> {
		try {
			switch (message.kind) {
				case "delivery":
					return await processDelivery(message.delivery);
				case "lease-step":
					return await leaseStep(message.step);
				case "repair":
					if (message.platformSchedule && env.VERCEL_ENV !== "production")
						return;
					if (env.VERCEL_ENV === "production") await queueStrandedSweeps();
					await fleetTick();
					await repair();
					return;
				case "plan-usage":
					return await tenantPlan.deliver(message.usage);
				case "stranded-sweep":
					if (env.VERCEL_ENV === "production") await sweepStranded();
					return;
				case "manual":
					await repair();
					return;
			}
		} finally {
			await fleet.flushUsage().catch(() => undefined);
		}
	}

	const queueWakeup = createQueueHandoffHandler<RelayQueueMessage>({
		origin,
		secret: cronSecret,
		run,
		codec: {
			parse: parseRelayQueueMessage,
			isRepairTick,
			maxBodyBytes: Math.ceil((MAX_DELIVERY_BODY_BYTES * 4) / 3) + 4096,
		},
	});
	const scheduledRepair = createScheduledRepairHandler({
		secret: cronSecret,
		enqueue: () =>
			options.send(
				RELAY_QUEUE_TOPICS.repair,
				encodeRelayQueueMessage({
					kind: "repair",
					source: "static",
					platformSchedule: false,
				}),
				{ retentionSeconds: 3600 },
			),
	});
	const sandboxQuota = sandbox
		? createSandboxProxyQuotaHandler(store)
		: undefined;

	return Object.freeze({
		origin,
		store,
		run,
		readiness,
		composedFor: tenantPlan.composedFor,
		close: () => fleet.close(),
		async handle(request: Request): Promise<Response> {
			const pathname = new URL(request.url).pathname;
			if (request.method === "GET" && pathname === "/readyz") {
				let report: StatelessRelayReadiness;
				try {
					report = await readiness();
				} catch {
					report = {
						ready: false,
						configService: false,
						configStale: false,
						cache: false,
						executionHost: !!sandbox,
						workers: "starting",
					};
				}
				return Response.json(report, {
					status: report.ready ? 200 : 503,
					headers: { "Cache-Control": "no-store" },
				});
			}
			if (pathname === "/ci/internal/queue-wakeup") return queueWakeup(request);
			if (pathname === "/ci/internal/sandbox/quota")
				return sandboxQuota
					? sandboxQuota(request)
					: new Response(null, { status: 503 });
			const deniedEgress = denyDirectSandboxEgress(request);
			if (deniedEgress) return deniedEgress;
			if (pathname === "/ci/internal/tick") return scheduledRepair(request);
			if (isRelayMcpOauthPath(pathname))
				return (
					(await mcpOauth.handle(request)) ??
					Response.json({ error: "not found" }, { status: 404 })
				);
			if (pathname.startsWith(RELAY_OWNER_LOGIN_PREFIX))
				return (
					(await ownerLogin.handle(request)) ??
					Response.json({ error: "not found" }, { status: 404 })
				);
			if (pathname.startsWith("/ci/app-bootstrap/"))
				try {
					return (
						(await onboarding.handle(request)) ??
						Response.json({ error: "not found" }, { status: 404 })
					);
				} finally {
					await fleet.flushUsage().catch(() => undefined);
				}
			try {
				return await handler(request);
			} finally {
				await fleet.flushUsage().catch(() => undefined);
			}
		},
	});
}

export { relayConfigurationGaps, relayOwnerAccount } from "../src/preflight.js";
