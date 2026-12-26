import {
	createBoundedFetchTransport,
	guardTransport,
	type HttpTransport,
	type TransportResponse,
} from "@hobo/core";
import type { CueCheck } from "@hobo/core/cue";
import { parseJsonValue } from "@hobo/core/json";
import {
	checkClaimableNeonAccessToken,
	checkClaimableNeonClaimCode,
	checkClaimableNeonClaimStatus,
	checkClaimableNeonCredentials,
	checkClaimableNeonErrorBody,
	checkClaimableNeonIdentity,
	checkClaimableNeonIntent,
	checkClaimableNeonRegistration,
	type ParsedClaimableNeonIdentity,
	type ParsedClaimableNeonIntent,
} from "./_generated/cue/claimable_neon/parse.js";
import type {
	ClaimableNeonAllocation,
	ClaimableNeonIdentity,
	ClaimableNeonIntent,
} from "./_generated/cue/claimable_neon/types.js";
import { NeonProviderError, type ProviderErrorCode } from "./errors.js";

export type {
	ClaimableNeonAllocation,
	ClaimableNeonIdentity,
	ClaimableNeonIntent,
};

const HOST = "claimable.neon.tech";
export const CLAIMABLE_NEON_ORIGIN = `https://${HOST}`;
const REGISTER_PATH = "/v1/agent/identity";
const MAX_RESPONSE_BYTES = 64 * 1024;
const TIMEOUT_MS = 15_000;
const TOKEN_MARGIN_MS = 30_000;

export interface ClaimableNeonIntentStore {
	readonly visibility: "private-custody";
	get(key: string): Promise<ClaimableNeonIntent | undefined>;
	claim(
		intent: Extract<ClaimableNeonIntent, { state: "in-flight" }>,
	): Promise<boolean>;
	settle(
		intent: Exclude<ClaimableNeonIntent, { state: "in-flight" }>,
	): Promise<void>;
}

export type RegisterClaimableNeonInput = {
	readonly source: string;
	readonly idempotencyKey: string;
};

export type RegisteredClaimableNeon = {
	readonly allocation: ClaimableNeonAllocation;
	readonly adopted: boolean;
};

export type ClaimableNeonConnection = {
	readonly databaseUrl: string;
	readonly expiresAtMs: number;
};

export type ClaimableNeonHandover = {
	readonly claimUrl: string;
	readonly expiresAtMs: number;
	readonly pollIntervalMs: number;
};

export type ClaimableNeonProgress = "pending" | "accepted" | "reconciled";

export type ClaimableNeonClient = {
	register(input: RegisterClaimableNeonInput): Promise<RegisteredClaimableNeon>;
	connection(identity: ClaimableNeonIdentity): Promise<ClaimableNeonConnection>;
	handOver(identity: ClaimableNeonIdentity): Promise<ClaimableNeonHandover>;
	progress(identity: ClaimableNeonIdentity): Promise<ClaimableNeonProgress>;
};

export type ClaimableNeonClientOptions = {
	readonly http: HttpTransport;
	readonly store: ClaimableNeonIntentStore;
	readonly clock: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly maxAttempts?: number;
};

export function claimableNeonHttp(
	fetchImpl: typeof globalThis.fetch,
): HttpTransport {
	return createBoundedFetchTransport({ fetchImpl });
}

export function parseClaimableNeonIntent(
	text: string,
): ParsedClaimableNeonIntent | undefined {
	const checked = checkClaimableNeonIntent(parseJsonValue(text));
	return checked.ok ? checked.value : undefined;
}

export function serializeClaimableNeonIdentity(
	identity: ClaimableNeonIdentity,
): string {
	return JSON.stringify({
		projectId: identity.projectId,
		assertion: identity.assertion,
	});
}

export function parseClaimableNeonIdentity(
	text: string,
): ParsedClaimableNeonIdentity {
	const checked = checkClaimableNeonIdentity(parseJsonValue(text));
	if (checked.ok) return checked.value;
	throw new NeonProviderError(
		"SECRET_CUSTODY_UNAVAILABLE",
		"custody did not return a Claimable Neon identity",
	);
}

const VENDOR_CODES = new Map<string, ProviderErrorCode>([
	["invalid_grant", "PROVIDER_AUTH_FAILED"],
	["unauthorized", "PROVIDER_AUTH_FAILED"],
	["token_expired", "PROVIDER_AUTH_FAILED"],
	["scope_insufficient", "PROVIDER_AUTH_FAILED"],
	["claim_in_progress", "CLAIM_IN_PROGRESS"],
	["project_claimed", "PROJECT_CLAIMED"],
	["project_expired", "LEASE_EXPIRED"],
	["upstream_error", "PROVIDER_UNAVAILABLE"],
]);

function retryAfterMs(
	response: TransportResponse,
	nowMs: number,
): number | undefined {
	const raw = Object.entries(response.headers).find(
		([name]) => name.toLowerCase() === "retry-after",
	)?.[1];
	if (raw === undefined) return undefined;
	const waitMs = /^\d+$/u.test(raw)
		? Number(raw) * 1000
		: Date.parse(raw) - nowMs;
	return Number.isFinite(waitMs)
		? Math.min(300_000, Math.max(0, waitMs))
		: undefined;
}

function refusal(
	action: string,
	response: TransportResponse,
	nowMs: number,
): NeonProviderError {
	const body = checkClaimableNeonErrorBody(parseJsonValue(response.body));
	const failure = body.ok ? body.value.error : undefined;
	const waitMs = retryAfterMs(response, nowMs);
	const fallback: ProviderErrorCode =
		response.status === 429
			? "PROVIDER_RATE_LIMITED"
			: response.status === 401 || response.status === 403
				? "PROVIDER_AUTH_FAILED"
				: response.status >= 500
					? "PROVIDER_UNAVAILABLE"
					: "PROVIDER_CONTRACT_CHANGED";
	return new NeonProviderError(
		VENDOR_CODES.get(failure?.code ?? "") ?? fallback,
		`Claimable Neon refused to ${action} (${failure?.code ?? `HTTP ${response.status}`})${failure === undefined ? "" : `: ${failure.message}`}`,
		{
			retryable:
				failure?.retryable ??
				(response.status === 429 || response.status >= 500),
			...(waitMs === undefined ? undefined : { retryAfterMs: waitMs }),
			detail: {
				status: response.status,
				...(failure === undefined ? undefined : { vendorCode: failure.code }),
			},
		},
	);
}

function accepted<Name extends string, T>(
	action: string,
	status: number,
	checked: CueCheck<Name, T>,
) {
	if (checked.ok) return checked.value;
	throw new NeonProviderError(
		"PROVIDER_CONTRACT_CHANGED",
		`Claimable Neon's answer to ${action} does not match its documented shape: ${checked.violations.map(({ path, keyword }) => `${path || "/"} ${keyword}`).join(", ")}`,
		{ detail: { status } },
	);
}

function instantMs(value: string): number {
	const ms = Date.parse(value);
	if (Number.isSafeInteger(ms) && ms > 0) return ms;
	throw new NeonProviderError(
		"PROVIDER_CONTRACT_CHANGED",
		"Claimable Neon returned an expiry that is not a real instant",
	);
}

const succeeded = (response: TransportResponse) =>
	response.status >= 200 && response.status < 300;

const neverRegistered = (response: TransportResponse) =>
	response.status >= 400 && response.status < 500 && response.status !== 408;

export function createClaimableNeonClient(
	options: ClaimableNeonClientOptions,
): ClaimableNeonClient {
	const { store, clock } = options;
	if (store.visibility !== "private-custody")
		throw new NeonProviderError(
			"SECRET_CUSTODY_UNAVAILABLE",
			"the Claimable Neon intent store must be private custody, because it holds the identity assertion",
		);
	const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 3, 6));
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const http = guardTransport(options.http, {
		allowedHosts: [HOST],
		allowedPathPrefixes: [REGISTER_PATH, "/v1/oauth2/token", "/v1/projects/"],
		maxTimeoutMs: TIMEOUT_MS,
		maxResponseBytes: MAX_RESPONSE_BYTES,
	});
	const tokens = new Map<
		string,
		{ readonly value: string; readonly expiresAtMs: number }
	>();

	async function send(
		action: string,
		request: {
			readonly method: "GET" | "POST";
			readonly path: string;
			readonly headers?: Readonly<Record<string, string>>;
			readonly body?: string;
		},
	): Promise<TransportResponse> {
		try {
			return await http({
				method: request.method,
				url: `${CLAIMABLE_NEON_ORIGIN}${request.path}`,
				headers: {
					accept: "application/json",
					"user-agent": "hobo-data-neon",
					...request.headers,
				},
				...(request.body === undefined ? undefined : { body: request.body }),
				timeoutMs: TIMEOUT_MS,
				maxResponseBytes: MAX_RESPONSE_BYTES,
			});
		} catch (cause) {
			throw new NeonProviderError(
				"PROVIDER_OPERATION_AMBIGUOUS",
				`the request to ${action} did not complete`,
				{
					retryable: request.path !== REGISTER_PATH,
					cause: cause instanceof Error ? cause : new Error(String(cause)),
				},
			);
		}
	}

	async function repeatable(
		action: string,
		request: Parameters<typeof send>[1],
	): Promise<TransportResponse> {
		for (let attempt = 1; ; attempt += 1) {
			const outcome = await send(action, request).catch(
				(cause: NeonProviderError) => cause,
			);
			if (!(outcome instanceof NeonProviderError) && succeeded(outcome))
				return outcome;
			const error =
				outcome instanceof NeonProviderError
					? outcome
					: refusal(action, outcome, clock());
			if (!error.retryable || attempt >= maxAttempts) throw error;
			await sleep(Math.max(250 * 2 ** (attempt - 1), error.retryAfterMs ?? 0));
		}
	}

	async function accessToken(
		{ assertion }: ClaimableNeonIdentity,
		renew: boolean,
	): Promise<string> {
		const held = tokens.get(assertion);
		if (
			!renew &&
			held !== undefined &&
			held.expiresAtMs - TOKEN_MARGIN_MS > clock()
		)
			return held.value;
		tokens.delete(assertion);
		const action = "exchange the identity assertion";
		const requestedAtMs = clock();
		const response = await repeatable(action, {
			method: "POST",
			path: "/v1/oauth2/token",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
				assertion,
				resource: `${CLAIMABLE_NEON_ORIGIN}/`,
			}).toString(),
		});
		const token = accepted(
			action,
			response.status,
			checkClaimableNeonAccessToken(parseJsonValue(response.body)),
		);
		tokens.set(assertion, {
			value: token.access_token,
			expiresAtMs: requestedAtMs + token.expires_in * 1000,
		});
		return token.access_token;
	}

	async function authorized(
		action: string,
		identity: ClaimableNeonIdentity,
		method: "GET" | "POST",
		resource: "credentials" | "claim",
	): Promise<TransportResponse> {
		const attempt = async (renew: boolean) =>
			repeatable(action, {
				method,
				path: `/v1/projects/${identity.projectId}/${resource}`,
				headers: {
					authorization: `Bearer ${await accessToken(identity, renew)}`,
				},
			});
		try {
			return await attempt(false);
		} catch (cause) {
			if (!(cause instanceof NeonProviderError) || cause.detail.status !== 401)
				throw cause;
			return attempt(true);
		}
	}

	return {
		async register({ source, idempotencyKey: key }) {
			const recorded = await store.get(key);
			if (recorded?.state === "created")
				return { allocation: recorded.allocation, adopted: true };
			const intent = {
				state: "in-flight",
				key,
				source,
				attemptedAtMs: clock(),
			} as const;
			if (!checkClaimableNeonIntent(intent).ok)
				throw new NeonProviderError(
					"PROVIDER_CONTRACT_CHANGED",
					"a Claimable Neon registration needs a source of 1-100 characters and a stable key of 8-128 identifier characters",
				);
			if (recorded?.state === "in-flight" || !(await store.claim(intent)))
				throw new NeonProviderError(
					"PROVIDER_OPERATION_AMBIGUOUS",
					"an earlier registration with this key has no recorded outcome. Neon documents no way to look it up, so HoBo does not register a second project",
				);
			const action = "register a project";
			const response = await send(action, {
				method: "POST",
				path: REGISTER_PATH,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres"],
					source,
				}),
			});
			if (!succeeded(response)) {
				const error = refusal(action, response, clock());
				if (
					neverRegistered(response) &&
					error.code !== "PROVIDER_UNAVAILABLE"
				) {
					await store.settle({ ...intent, state: "failed" });
					throw error;
				}
				throw new NeonProviderError(
					"PROVIDER_OPERATION_AMBIGUOUS",
					`${error.message}. The project may or may not exist`,
					{ detail: error.detail },
				);
			}
			const registration = accepted(
				action,
				response.status,
				checkClaimableNeonRegistration(parseJsonValue(response.body)),
			);
			const allocation = {
				identity: {
					projectId: registration.project.id,
					assertion: registration.identity_assertion,
				},
				regionId: registration.project.region_id,
				expiresAtMs: instantMs(registration.project.expires_at),
			};
			const postgres = registration.capabilities.some(
				({ capability, granted }) => capability === "postgres" && granted,
			);
			await store.settle(
				postgres
					? { ...intent, state: "created", allocation }
					: { ...intent, state: "failed" },
			);
			if (!postgres)
				throw new NeonProviderError(
					"PROVIDER_CONTRACT_CHANGED",
					"Claimable Neon registered a project without granting postgres. The project expires unclaimed",
				);
			return { allocation, adopted: false };
		},

		async connection(identity) {
			const action = "read the project's credentials";
			const response = await authorized(action, identity, "GET", "credentials");
			const credentials = accepted(
				action,
				response.status,
				checkClaimableNeonCredentials(parseJsonValue(response.body)),
			);
			if (credentials.project_id !== identity.projectId)
				throw new NeonProviderError(
					"PROVISIONING_CONFLICT",
					"Claimable Neon answered with another project's credentials",
				);
			return {
				databaseUrl: credentials.database_url,
				expiresAtMs: instantMs(credentials.expires_at),
			};
		},

		async handOver(identity) {
			const action = "create a claim code";
			const requestedAtMs = clock();
			const response = await authorized(action, identity, "POST", "claim");
			const code = accepted(
				action,
				response.status,
				checkClaimableNeonClaimCode(parseJsonValue(response.body)),
			);
			return {
				claimUrl: code.verification_uri_complete,
				expiresAtMs: requestedAtMs + code.expires_in * 1000,
				pollIntervalMs: code.interval * 1000,
			};
		},

		async progress(identity) {
			const action = "read the claim status";
			const response = await authorized(action, identity, "GET", "claim");
			const status = accepted(
				action,
				response.status,
				checkClaimableNeonClaimStatus(parseJsonValue(response.body)),
			);
			if (status.reconciled) return "reconciled";
			return status.state === "reconciled" ? "accepted" : status.state;
		},
	};
}
