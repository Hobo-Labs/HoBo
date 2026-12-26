import { collectUnique } from "@hobo/core/collect-unique";
import {
	type NeonClaimCode,
	type NeonDatabaseObservation,
	type NeonProjectIdentity,
	parseNeonAccessToken,
	parseNeonClaimCode,
	parseNeonClaimProgress,
	parseNeonCredentials,
	parseNeonIdentity,
	parseNeonProjectId,
	parseNeonRegistration,
	readNeonErrorEnvelope,
	serializeNeonIdentity,
} from "./api.js";
import { NeonProviderError, providerErrorForStatus } from "./errors.js";
import {
	createGuardedTransport,
	DEFAULT_TRANSPORT_POLICY,
	type NeonTransport,
	type TransportPolicy,
	type TransportRequest,
} from "./transport.js";

export const NEON_CLAIMABLE_API_BASE = "https://claimable.neon.tech/v1";

const TOKEN_RESOURCE = "https://claimable.neon.tech/";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const TRANSFER_CODES: ReadonlySet<string> = new Set([
	"claim_in_progress",
	"project_claimed",
	"scope_insufficient",
]);

export type IdempotencyState = "in-flight" | "created" | "failed";

export type IdempotencyRecord = {
	readonly key: string;
	readonly state: IdempotencyState;
	readonly ref: string;
	readonly attemptedAtMs: number;
	readonly identity?: string;
};

export interface IdempotencyStore {
	/** Native keys and ids are bearer capabilities: this cache is private custody, never public events. */
	readonly visibility: "private-custody";
	get(key: string): Promise<IdempotencyRecord | undefined>;
	put(record: IdempotencyRecord): Promise<void>;
	/** Atomically claim an absent or definitely failed intent. Durable stores must CAS. */
	claim(record: IdempotencyRecord): Promise<boolean>;
}

export function createInMemoryIdempotencyStore(
	seed: readonly IdempotencyRecord[] = [],
): IdempotencyStore {
	const seeded = collectUnique(
		seed,
		(record) => record.key,
		() => false,
	);
	if (seeded.kind === "conflict") throw seeded.error;
	const records = new Map<string, IdempotencyRecord>(seeded.entries);
	return {
		visibility: "private-custody",
		async claim(record) {
			const previous = records.get(record.key);
			if (previous !== undefined && previous.state !== "failed") return false;
			records.set(record.key, structuredClone(record));
			return true;
		},
		async get(key) {
			const record = records.get(key);
			return record === undefined ? undefined : structuredClone(record);
		},
		async put(record) {
			records.set(record.key, structuredClone(record));
		},
	};
}

export type CreateDatabaseInput = {
	readonly ref: string;
	readonly idempotencyKey: string;
};

export type CreateDatabaseOutcome = {
	readonly response: NeonDatabaseObservation;
	readonly identity: NeonProjectIdentity;
	readonly adopted: boolean;
};

export type NeonClientOptions = {
	readonly transport: NeonTransport;
	readonly store: IdempotencyStore;
	/** Injected clock. Nothing in this package reads `Date.now()` directly. */
	readonly clock: () => number;
	readonly policy?: TransportPolicy;
	readonly baseUrl?: string;
	readonly sleep?: (ms: number) => Promise<void>;
	/** Read attempts, including the first. Creates are always exactly one. */
	readonly maxReadAttempts?: number;
	readonly retryBaseDelayMs?: number;
	readonly userAgent?: string;
};

export type NeonClient = {
	createDatabase(input: CreateDatabaseInput): Promise<CreateDatabaseOutcome>;
	adoptDatabase(
		input: CreateDatabaseInput,
	): Promise<CreateDatabaseOutcome | undefined>;
	getDatabase(identity: NeonProjectIdentity): Promise<NeonDatabaseObservation>;
	createClaimCode(identity: NeonProjectIdentity): Promise<NeonClaimCode>;
};

const REF = /^[A-Za-z0-9][A-Za-z0-9._@/-]{0,63}$/u;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u;
export function validateCreateDatabaseInput(input: CreateDatabaseInput): void {
	if (!REF.test(input.ref))
		throw new NeonProviderError(
			"PROVIDER_CONTRACT_CHANGED",
			"ref must be a short identifier; Claimable Neon records it as the source of the project",
		);
	if (!IDEMPOTENCY_KEY.test(input.idempotencyKey))
		throw new NeonProviderError(
			"PROVIDER_CONTRACT_CHANGED",
			"idempotency key must be 8-128 identifier characters",
		);
}

function retryAfterMs(
	headers: Readonly<Record<string, string>>,
	now: number,
): number | undefined {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== "retry-after") continue;
		const seconds = Number(value);
		if (Number.isFinite(seconds) && seconds >= 0)
			return Math.min(seconds, 300) * 1000;
		const at = Date.parse(value);
		if (Number.isFinite(at)) return Math.min(300_000, Math.max(0, at - now));
	}
	return undefined;
}

export function createNeonClient(options: NeonClientOptions): NeonClient {
	if (options.store.visibility !== "private-custody")
		throw new NeonProviderError(
			"SECRET_CUSTODY_UNAVAILABLE",
			"native idempotency state requires private custody; public event stores are forbidden",
		);
	if (!(options.store.claim instanceof Function))
		throw new NeonProviderError(
			"PROVIDER_CONTRACT_CHANGED",
			"anonymous database creation requires an atomic idempotency claim store",
		);
	const policy = options.policy ?? DEFAULT_TRANSPORT_POLICY;
	const transport = createGuardedTransport(options.transport, policy);
	const baseUrl = options.baseUrl ?? NEON_CLAIMABLE_API_BASE;
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const maxReadAttempts = Math.max(
		1,
		Math.min(options.maxReadAttempts ?? 3, 6),
	);
	const retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
	const headers = {
		accept: "application/json",
		"user-agent": options.userAgent ?? "hobo-provider-neon/0.0.1",
	};
	type Call = {
		readonly operation: "exchange" | "read" | "claim";
		readonly method: TransportRequest["method"];
		readonly path: string;
		readonly headers: Readonly<Record<string, string>>;
		readonly body?: string;
	};

	async function send(call: Omit<Call, "operation">) {
		return await transport.request({
			method: call.method,
			url: `${baseUrl}${call.path}`,
			headers: { ...headers, ...call.headers },
			...(call.body === undefined ? undefined : { body: call.body }),
			timeoutMs: policy.timeoutMs,
			maxResponseBytes: policy.maxResponseBytes,
		});
	}

	function refusal(
		response: Awaited<ReturnType<typeof send>>,
		operation: Parameters<typeof providerErrorForStatus>[1]["operation"],
	) {
		const envelope = readNeonErrorEnvelope(response.body);
		const retryAfter = retryAfterMs(response.headers, options.clock());
		return providerErrorForStatus(response.status, {
			operation,
			body: response.body,
			...(envelope === undefined ? undefined : { envelope }),
			...(retryAfter === undefined ? undefined : { retryAfterMs: retryAfter }),
		});
	}

	async function call(input: Call): Promise<string> {
		for (let attempt = 1; ; attempt += 1) {
			const response = await send(input);
			if (response.status >= 200 && response.status < 300) return response.body;
			const error = refusal(response, input.operation);
			if (!error.retryable || attempt >= maxReadAttempts) throw error;
			await sleep(
				Math.max(
					retryBaseDelayMs * 2 ** (attempt - 1),
					error.retryAfterMs ?? 0,
				),
			);
		}
	}

	async function authorize(identity: NeonProjectIdentity) {
		const token = parseNeonAccessToken(
			await call({
				operation: "exchange",
				method: "POST",
				path: "/oauth2/token",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: JWT_BEARER_GRANT,
					assertion: identity.identityAssertion,
					resource: TOKEN_RESOURCE,
				}).toString(),
			}),
		);
		return { authorization: `Bearer ${token}` };
	}

	async function getDatabase(
		identity: NeonProjectIdentity,
	): Promise<NeonDatabaseObservation> {
		const project = `/projects/${parseNeonProjectId(identity.projectId)}`;
		const authorization = await authorize(identity);
		const read = (path: string) =>
			call({
				operation: "read",
				method: "GET",
				path: `${project}${path}`,
				headers: authorization,
			});
		let credentials: string;
		try {
			credentials = await read("/credentials");
		} catch (cause) {
			if (
				!(cause instanceof NeonProviderError) ||
				!TRANSFER_CODES.has(String(cause.detail.providerCode))
			)
				throw cause;
			return {
				projectId: identity.projectId,
				status: parseNeonClaimProgress(await read("/claim")),
				connectionString: null,
				expiresAtMs: identity.expiresAtMs,
				expiresAtIso: new Date(identity.expiresAtMs).toISOString(),
			};
		}
		const observed = parseNeonCredentials(credentials);
		if (observed.projectId !== identity.projectId)
			throw new NeonProviderError(
				"PROVISIONING_CONFLICT",
				"provider observation returned a foreign project identity",
			);
		return observed;
	}

	async function createClaimCode(
		identity: NeonProjectIdentity,
	): Promise<NeonClaimCode> {
		const requestedAtMs = options.clock();
		return parseNeonClaimCode(
			await call({
				operation: "claim",
				method: "POST",
				path: `/projects/${parseNeonProjectId(identity.projectId)}/claim`,
				headers: await authorize(identity),
			}),
			requestedAtMs,
		);
	}

	async function adoptDatabase(
		input: CreateDatabaseInput,
	): Promise<CreateDatabaseOutcome | undefined> {
		validateCreateDatabaseInput(input);
		const existing = await options.store.get(input.idempotencyKey);
		if (existing?.identity !== undefined) {
			const identity = parseNeonIdentity(existing.identity);
			return {
				response: await getDatabase(identity),
				identity,
				adopted: true,
			};
		}
		if (existing !== undefined && existing.state !== "failed")
			throw new NeonProviderError(
				"PROVIDER_OPERATION_AMBIGUOUS",
				"a previous create with this idempotency key did not resolve; a second create would orphan an anonymous project, which expires by itself 72 hours after its creation",
				{ detail: { attemptedAtMs: existing.attemptedAtMs } },
			);
		return undefined;
	}

	async function createDatabase(
		input: CreateDatabaseInput,
	): Promise<CreateDatabaseOutcome> {
		const adopted = await adoptDatabase(input);
		if (adopted !== undefined) return adopted;

		const intent = {
			key: input.idempotencyKey,
			ref: input.ref,
			attemptedAtMs: options.clock(),
		};
		if (!(await options.store.claim({ ...intent, state: "in-flight" })))
			throw new NeonProviderError(
				"PROVIDER_OPERATION_AMBIGUOUS",
				"another worker owns this create intent; observe it before any further mutation",
			);

		let response: Awaited<ReturnType<typeof send>>;
		try {
			response = await send({
				method: "POST",
				path: "/agent/identity",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres"],
					source: input.ref,
				}),
			});
		} catch (cause) {
			if (cause instanceof NeonProviderError) throw cause;
			throw new NeonProviderError(
				"PROVIDER_OPERATION_AMBIGUOUS",
				"the create request did not complete; the project may or may not exist",
				{ cause: cause instanceof Error ? cause : new Error(String(cause)) },
			);
		}
		if (response.status < 200 || response.status >= 300) {
			const error = refusal(response, "create");
			if (error.code !== "PROVIDER_OPERATION_AMBIGUOUS")
				await options.store.put({ ...intent, state: "failed" });
			throw error;
		}
		const { identity, postgresGranted } = parseNeonRegistration(response.body);
		await options.store.put({
			...intent,
			state: "created",
			identity: serializeNeonIdentity(identity),
		});
		if (!postgresGranted)
			throw new NeonProviderError(
				"PROVIDER_CONTRACT_CHANGED",
				"Claimable Neon created a project without Postgres",
			);
		return { response: await getDatabase(identity), identity, adopted: false };
	}

	return { adoptDatabase, createDatabase, getDatabase, createClaimCode };
}
