import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { JsonValue } from "@bufbuild/protobuf";
import {
	ciEventSinkFromEnv,
	createCiEventEmitter,
	createNodeRelayHandler,
	createRelaySetupMcp,
	isRelayMcpPath,
	type RelaySetupGaps,
	type RelaySetupMcp,
	reportRelayFailure,
	setRelayFailureEvents,
} from "@hobo/ci-gh-actions";
import { inputOrDefault, readEnvironment } from "@hobo/core/input";
import { checkInputText } from "@hobo/core/input-schemas";
import { InfisicalError } from "@hobo/secrets-infisical";
import {
	type MessageMetadata,
	QueueClient,
	type RetryHandler,
} from "@vercel/queue";
import { ProjectionError } from "./bitwarden-runtime.js";
import { STRANDED_SWEEP_HANDOFF_TIMEOUT_MS } from "./function-limits.js";
import {
	forwardQueueHandoff,
	QueueHandoffError,
	redeliverRefusedWakeup,
} from "./queue-forwarding.js";
import { createRelayHost, type HeldRelay } from "./relay-host.js";
import {
	encodeRelayQueueMessage,
	parseRelayQueueMessage,
	type RelayQueueMessage,
	type RelayQueueSend,
} from "./relay-queue.js";
import {
	createRelayRuntimeConfigLoader,
	type RelayConfigGaps,
	type RelayConfigSource,
	type RelayRuntimeConfig,
	RelayRuntimeConfigError,
	type RelayRuntimeConfigLoader,
	relayConfigSourceFromEnv,
} from "./relay-runtime-config.js";
import {
	acceptRelaySetupValue,
	createInfisicalRelaySetupWriter,
	RELAY_SETUP_ENTRIES,
} from "./relay-setup.js";
import { streamsBody } from "./relay-streams.js";
import {
	composeStatelessRelay,
	type StatelessRelay,
} from "./stateless-composition.js";
import { keepPlanUsage } from "./tenant-plan.js";

// Keep Vercel's default deployment pinning: the callback hands each message
// to the current production relay before acknowledging its original delivery.
const queue = new QueueClient();
const send: RelayQueueSend = async (topic, payload, options) => {
	await queue.send(topic, payload, options);
};
// With HOBO_CI_EVENTS_URL set, each relay failure is also a CloudEvent.
setRelayFailureEvents(
	createCiEventEmitter({
		source: relayEventSource(process.env, randomBytes(4).toString("hex")),
		sink: ciEventSinkFromEnv(process.env).sink,
	}),
);

export function relayEventSource(
	env: Readonly<Record<string, string | undefined>>,
	instance: string,
) {
	const setting = (name: string, fallback: string) =>
		inputOrDefault(name, readEnvironment(env, name, checkInputText), fallback);
	return {
		tenant: setting("HOBO_CI_EVENTS_TENANT", "hobo-ci"),
		streamId: `ci-relay/${setting("VERCEL_DEPLOYMENT_ID", "local")}/${instance}`,
		actorId: "hobo-ci-relay",
	};
}

/** When the config service last failed a refresh; cleared by the next success. */
let configStaleSince: number | undefined;
let loader:
	| {
			kind: RelayConfigSource["kind"];
			binding: RelayConfigSource["binding"];
			read: RelayConfigSource["read"];
			config: RelayRuntimeConfigLoader;
	  }
	| undefined;
/**
 * The relay's configuration and secrets, from the config service the
 * deployment names (`HOBO_CI_CONFIG_SERVICE`: `infisical`, or `env`). One
 * loader per instance, shared by the HTTP entry and the queue consumer.
 */
function configLoader() {
	if (loader) return loader;
	const source = relayConfigSourceFromEnv(process.env);
	const tracked: RelayConfigSource = {
		kind: source.kind,
		async read() {
			const entries = await source.read();
			configStaleSince = undefined;
			return entries;
		},
	};
	loader = {
		kind: source.kind,
		binding: source.binding,
		read: tracked.read,
		config: createRelayRuntimeConfigLoader({
			source: tracked,
			onRefreshFailed: (error) => {
				configStaleSince ??= Date.now();
				reportRelayFailure(
					"hobo_ci_config_refresh_failed",
					{ configService: source.kind },
					error,
				);
			},
		}),
	};
	return loader;
}

// public-contract: why `/readyz` says the relay did not start (its `state`).
export const RELAY_START_STATES = Object.freeze({
	/** The config service holds no valid relay configuration (yet). */
	notConfigured: "not-configured",
	/** The config service refused the relay's identity (OIDC trust). */
	configServiceDenied: "config-service-denied",
	/** The config service did not answer. */
	configServiceUnavailable: "config-service-unavailable",
	/** Anything else; the log names it. */
	startFailed: "start-failed",
} as const);
export type RelayStartState =
	(typeof RELAY_START_STATES)[keyof typeof RELAY_START_STATES];

const DENIED_CODES: ReadonlySet<string> = new Set([
	"jwt-unavailable",
	"login-denied",
	"unauthorized",
	"forbidden",
]);

/** The relay could not start; `state` is what `/readyz` reports. */
export class RelayStartError extends Error {
	readonly state: RelayStartState;
	readonly gaps: RelayConfigGaps | undefined;
	constructor(state: RelayStartState, gaps?: RelayConfigGaps) {
		super(`relay initialization failed (${state})`);
		this.name = "RelayStartError";
		this.state = state;
		this.gaps = gaps;
	}
}

export function relayStartGaps(error: Error): RelayConfigGaps | undefined {
	if (error instanceof RelayStartError) return error.gaps;
	if (error instanceof RelayRuntimeConfigError) return error.gaps;
	return undefined;
}

/** The typed reason a startup failure gives at `/readyz`: a name, never a value. */
export function relayStartState(error: Error): RelayStartState {
	if (error instanceof ProjectionError)
		return error.denied
			? RELAY_START_STATES.configServiceDenied
			: RELAY_START_STATES.configServiceUnavailable;
	if (error instanceof RelayStartError) return error.state;
	if (error instanceof RelayRuntimeConfigError)
		return RELAY_START_STATES.notConfigured;
	if (error instanceof InfisicalError) {
		if (DENIED_CODES.has(error.code))
			return RELAY_START_STATES.configServiceDenied;
		// A binding that fails its parser, or a folder that is not there, is
		// configuration not yet in place, not an outage.
		return error.code === "invalid-input" || error.code === "not-found"
			? RELAY_START_STATES.notConfigured
			: RELAY_START_STATES.configServiceUnavailable;
	}
	return RELAY_START_STATES.startFailed;
}

export function buildCommit(
	env: Readonly<Record<string, string | undefined>>,
): string | null {
	const value = (env.VERCEL_GIT_COMMIT_SHA ?? env.HOBO_CI_SOURCE_SHA ?? "")
		.trim()
		.toLowerCase();
	return /^[0-9a-f]{40}$/u.test(value) ? value : null;
}

async function composeRelay(): Promise<StatelessRelay> {
	const { kind, binding, read, config } = configLoader();
	const scoped = kind === "bitwarden-oidc" ? await config.load() : undefined;
	return composeStatelessRelay({
		env: process.env,
		config: scoped
			? { load: async () => scoped, invalidate: config.invalidate }
			: config,
		configService: kind,
		configStaleSince: () => configStaleSince,
		send,
		...(kind === "infisical" && binding !== undefined
			? {
					ownerSignOut: {
						read,
						write: createInfisicalRelaySetupWriter(binding),
					},
				}
			: undefined),
	});
}

const HOST_FAILURE_EVENTS = Object.freeze({
	stateless: "hobo_ci_relay_init_failed",
	replace: "hobo_ci_relay_replace_failed",
	close: "hobo_ci_relay_close_failed",
} as const);

const relayHost = createRelayHost<StatelessRelay, RelayRuntimeConfig>({
	compose: composeRelay,
	load: () => configLoader().config.load(),
	composedFor: (relay, config) => relay.composedFor(config),
	close: (relay) => relay.close(),
	nowMs: () => Date.now(),
	onFailure: (stage, error) =>
		reportRelayFailure(HOST_FAILURE_EVENTS[stage], { stage }, error),
});

async function holdRelay(): Promise<HeldRelay<StatelessRelay>> {
	try {
		if (scopedConfig())
			return { relay: await composeScopedRelay(), release: () => undefined };
		return await relayHost.hold();
	} catch (error) {
		throw error instanceof Error
			? new RelayStartError(relayStartState(error), relayStartGaps(error))
			: new RelayStartError(RELAY_START_STATES.startFailed);
	}
}

function scopedConfig(): boolean {
	try {
		return configLoader().kind === "bitwarden-oidc";
	} catch {
		return false;
	}
}

async function composeScopedRelay(): Promise<StatelessRelay> {
	try {
		return await composeRelay();
	} catch (error) {
		reportRelayFailure(
			HOST_FAILURE_EVENTS.stateless,
			{ stage: "stateless" },
			error instanceof Error ? error : undefined,
		);
		throw error;
	}
}

async function withRelay<Result>(
	use: (relay: StatelessRelay) => Promise<Result>,
): Promise<Result> {
	const { relay, release } = await holdRelay();
	try {
		return await use(relay);
	} finally {
		release();
	}
}

export type RelaySetupHost = Readonly<{
	origin: string;
	handle: (request: Request) => Promise<Response>;
}>;

export async function relaySetupGaps<Loaded>(
	load: () => Promise<Loaded>,
): Promise<RelaySetupGaps> {
	try {
		await load();
		return { state: "configured", missing: [], invalid: [] };
	} catch (error) {
		const failure = error instanceof Error ? error : undefined;
		const gaps = failure === undefined ? undefined : relayStartGaps(failure);
		return {
			state:
				failure === undefined
					? RELAY_START_STATES.startFailed
					: relayStartState(failure),
			missing: gaps?.missing ?? [],
			invalid: gaps?.invalid ?? [],
		};
	}
}

export function relaySetupOrigin(
	env: Readonly<Record<string, string | undefined>>,
): string | undefined {
	const host = env.VERCEL_PROJECT_PRODUCTION_URL?.trim() ?? "";
	if (!/^[a-z0-9.-]{1,253}$/u.test(host)) return undefined;
	return `https://${host}`;
}

let setupMcp: RelaySetupMcp | undefined;
function relaySetup(): RelaySetupHost | undefined {
	const origin = relaySetupOrigin(process.env);
	if (origin === undefined) return undefined;
	if (setupMcp === undefined) {
		let binding: RelayConfigSource["binding"];
		try {
			binding = configLoader().binding;
		} catch {
			binding = undefined;
		}
		setupMcp = createRelaySetupMcp({
			publicOrigin: origin,
			gaps: () => relaySetupGaps(() => withRelay(async () => undefined)),
			entries: RELAY_SETUP_ENTRIES,
			accept: acceptRelaySetupValue,
			write:
				binding === undefined
					? undefined
					: createInfisicalRelaySetupWriter(binding),
		});
	}
	return { origin, handle: setupMcp.handle };
}

/**
 * Vercel Node Function HTTP entrypoint. `/healthz` answers 200 whatever the
 * relay's state (the process is up) and names the build's commit; everything
 * else waits for the relay, and answers 503 while it cannot start (`/readyz`
 * says so in its body, with a `state` from `RELAY_START_STATES`).
 */
export function createHttpEntry(
	load: () => Promise<{
		origin: string;
		handle: (request: Request) => Promise<Response>;
		release?: () => void;
	}>,
	options: Readonly<{
		commit?: string | null;
		setup?: () => RelaySetupHost | undefined;
	}> = {},
) {
	const commit = options.commit ?? null;
	return async (
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> => {
		const path = (request.url ?? "/").split("?")[0] ?? "/";
		if (request.method === "GET" && path === "/healthz") {
			response.writeHead(200, {
				"Content-Type": "application/json",
				"Cache-Control": "no-store",
			});
			response.end(JSON.stringify({ ok: true, commit }));
			return;
		}
		try {
			const app = await load();
			try {
				await createNodeRelayHandler({
					origin: app.origin,
					handle: app.handle,
					streams: streamsBody,
				})(request, response);
			} finally {
				app.release?.();
			}
		} catch (error) {
			if (response.headersSent) {
				response.end();
				return;
			}
			const setup =
				isRelayMcpPath(path) || path.startsWith("/.well-known/")
					? options.setup?.()
					: undefined;
			if (setup !== undefined) {
				if (isRelayMcpPath(path)) {
					await createNodeRelayHandler({
						origin: setup.origin,
						handle: setup.handle,
					})(request, response);
					return;
				}
				response.writeHead(404, {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				});
				response.end(JSON.stringify({ error: "not found" }));
				return;
			}
			if (request.method === "GET" && path === "/readyz") {
				response.writeHead(503, {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				});
				const gaps = error instanceof Error ? relayStartGaps(error) : undefined;
				response.end(
					JSON.stringify({
						ready: false,
						// The relay could not start: `state` says whether the
						// config service holds no configuration, refused the
						// relay's identity, or did not answer.
						started: false,
						state:
							error instanceof Error
								? relayStartState(error)
								: RELAY_START_STATES.startFailed,
						...(gaps === undefined
							? undefined
							: { missing: gaps.missing, invalid: gaps.invalid }),
					}),
				);
				return;
			}
			response.writeHead(503, { "Cache-Control": "no-store" });
			response.end();
		}
	};
}
async function heldApplication() {
	const { relay, release } = await holdRelay();
	return { origin: relay.origin, handle: relay.handle, release };
}

export const http = createHttpEntry(heldApplication, {
	commit: buildCommit(process.env),
	setup: relaySetup,
});

let queueBindingReported = false;
/** Emit bounded routing metadata once per instance; message payloads and
 * receipt handles stay private. A failed logger never changes queue behavior. */
export function reportQueueBinding(metadata: MessageMetadata) {
	if (
		queueBindingReported ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(metadata.topicName) ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(metadata.consumerGroup)
	)
		return;
	try {
		console.info(
			JSON.stringify({
				event: "hobo_ci_queue_binding",
				topic: metadata.topicName,
				consumerGroup: metadata.consumerGroup,
			}),
		);
		queueBindingReported = true;
	} catch {
		// Logging must not alter acknowledgement or retry behavior.
	}
}

/**
 * What the queue does with a message this callback failed to hand over.
 *
 * A relay that answered 503 gets the message again after a delay the queue
 * itself holds (`redeliverRefusedWakeup`). Thrown straight back, production
 * redelivered each message about every 15 s for as long as the relay was
 * down. The queue client reports nothing for a rescheduled message, so the
 * one line that names the status is written here.
 */
export const retryQueueWakeup: RetryHandler = (error, metadata) => {
	const directive = redeliverRefusedWakeup(error, metadata);
	if (directive && "afterSeconds" in directive)
		reportRelayFailure(
			"hobo_ci_queue_handoff_deferred",
			{
				status: error instanceof QueueHandoffError ? error.status : 0,
				afterSeconds: directive.afterSeconds,
				deliveryCount: metadata.deliveryCount,
			},
			error instanceof Error ? error : undefined,
		);
	return directive;
};

async function handOver(parsed: RelayQueueMessage): Promise<void> {
	if (process.env.VERCEL_ENV !== "production") {
		await withRelay((relay) => relay.run(parsed));
		return;
	}
	const config = await configLoader().config.load();
	await forwardQueueHandoff({
		origin: config.HOBO_CI_PUBLIC_URL,
		secret: config.CRON_SECRET,
		body: encodeRelayQueueMessage(parsed),
		...(parsed.kind === "stranded-sweep"
			? { timeoutMs: STRANDED_SWEEP_HANDOFF_TIMEOUT_MS }
			: undefined),
	});
}

async function queueCallback(
	message: JsonValue,
	metadata: MessageMetadata,
	resend: RelayQueueSend,
): Promise<void> {
	reportQueueBinding(metadata);
	const parsed = parseRelayQueueMessage(message);
	if (parsed.kind !== "plan-usage") return handOver(parsed);
	await keepPlanUsage({
		usage: parsed.usage,
		createdAt: metadata.createdAt,
		nowMs: Date.now(),
		send: resend,
		deliver: () => handOver(parsed),
	});
}

/**
 * Register the queue callback on `client` together with its redelivery
 * policy. A function of the client so a test can see what is registered.
 */
export function registerQueueConsumer(
	client: Pick<QueueClient, "handleNodeCallback">,
	resend: RelayQueueSend = send,
) {
	return client.handleNodeCallback<JsonValue>(
		(message, metadata) => queueCallback(message, metadata, resend),
		{ retry: retryQueueWakeup },
	);
}

/** Private Vercel queue trigger, one function per topic (`vercel.json`). */
export const consume = registerQueueConsumer(queue);
