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
import { STRANDED_SWEEP_HANDOFF_TIMEOUT_MS } from "../config/function-limits.js";
import { ProjectionError } from "../platform/bitwarden-runtime.js";
import {
	createRelayRuntimeConfigLoader,
	type RelayConfigGaps,
	type RelayConfigSource,
	type RelayRuntimeConfig,
	RelayRuntimeConfigError,
	type RelayRuntimeConfigLoader,
	relayConfigSourceFromEnv,
} from "../platform/relay-runtime-config.js";
import {
	composeStatelessRelay,
	type StatelessRelay,
} from "../platform/stateless-composition.js";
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
import { createInfisicalRelaySetupWriter } from "./relay-setup.js";
import { streamsBody } from "./relay-streams.js";
import { RetryLater } from "./store-unavailable.js";
import { keepPlanUsage } from "./tenant-plan.js";

const queue = new QueueClient();
const send: RelayQueueSend = async (topic, payload, options) => {
	await queue.send(topic, payload, options);
};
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

let configStaleSince: number | undefined;
let loader:
	| {
			kind: RelayConfigSource["kind"];
			binding: RelayConfigSource["binding"];
			read: RelayConfigSource["read"];
			config: RelayRuntimeConfigLoader;
	  }
	| undefined;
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

export const RELAY_START_STATES = Object.freeze({
	notConfigured: "not-configured",
	configServiceDenied: "config-service-denied",
	configServiceUnavailable: "config-service-unavailable",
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

function relaySetup(): RelaySetupHost | undefined {
	const origin = relaySetupOrigin(process.env);
	if (origin === undefined) return undefined;
	const { handle } = createRelaySetupMcp({
		publicOrigin: origin,
		gaps: () => relaySetupGaps(() => withRelay(async () => undefined)),
		entries: [],
		accept: () => undefined,
		write: undefined,
	});
	return { origin, handle };
}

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
	} catch {}
}

class QueueConfigDeferred extends RetryLater {
	constructor(readonly state: RelayStartState) {
		super(30_000, "queue configuration unavailable");
		this.name = "QueueConfigDeferred";
	}
}

export const retryQueueWakeup: RetryHandler = (error, metadata) => {
	const directive = redeliverRefusedWakeup(error, metadata);
	if (!directive || !("afterSeconds" in directive)) return directive;
	const fields = {
		status: error instanceof QueueHandoffError ? error.status : 0,
		afterSeconds: directive.afterSeconds,
		deliveryCount: metadata.deliveryCount,
	};
	reportRelayFailure(
		"hobo_ci_queue_handoff_deferred",
		error instanceof QueueConfigDeferred
			? { ...fields, state: error.state }
			: fields,
		error instanceof Error ? error : undefined,
	);
	return directive;
};

async function handOver(parsed: RelayQueueMessage): Promise<void> {
	if (process.env.VERCEL_ENV !== "production") {
		await withRelay((relay) => relay.run(parsed));
		return;
	}
	let config: RelayRuntimeConfig;
	try {
		config = await configLoader().config.load();
	} catch (error) {
		if (
			error instanceof RelayRuntimeConfigError ||
			error instanceof ProjectionError
		)
			throw new QueueConfigDeferred(relayStartState(error));
		throw error;
	}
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

export function registerQueueConsumer(
	client: Pick<QueueClient, "handleNodeCallback">,
	resend: RelayQueueSend = send,
) {
	return client.handleNodeCallback<JsonValue>(
		(message, metadata) => queueCallback(message, metadata, resend),
		{ retry: retryQueueWakeup },
	);
}

export const consume = registerQueueConsumer(queue);
