/**
 * Typed operations against the documented Vercel REST endpoints this claim
 * strategy needs.
 *
 * Every call goes through the guarded transport, and the sponsoring credential
 * arrives as a {@link SecretValue} so it cannot be stringified into a log line,
 * an error message, or a receipt. Only the header builder exposes it.
 *
 * Deployment creation is deliberately *not* here. The claim-deployments guide
 * points at `POST /files` and `POST /deployments`, but their concrete versioned
 * paths were not read in this change, and a driver that guesses an endpoint
 * version is a driver that fails in production and blames the provider. It is an
 * injected port instead ({@link SponsoredDeploymentPort}).
 */

import {
	isJsonNumber,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";
import {
	providerIssuedId,
	type RevocationOutcome,
	revocationUnknown,
	revoked,
} from "@hobo/core/revocation";
import { SecretValue } from "@hobo/manifest-bindings";
import { parseSecretRef } from "@hobo/secrets-locators";
import {
	providerErrorForStatus,
	redactProviderText,
	VercelProviderError,
} from "./provider-errors.js";
import type { TransportRequest, VercelTransport } from "./transport.js";

export const VERCEL_API_BASE = "https://api.vercel.com" as const;

/** The dashboard ceremony URL. Bearer authority, never called by this driver. */
export const VERCEL_CLAIM_DEPLOYMENT_URL =
	"https://vercel.com/claim-deployment" as const;

export type SponsoringCredential = {
	/** Scoped to one sponsor project: deploy plus transfer, nothing else. */
	readonly token: SecretValue;
	/** The sponsor team the project lives in before the claim. */
	readonly sponsorAccountId: string;
	/** Token id, so revocation does not need the value a second time. */
	readonly tokenId: string;
};

export type ApiCallOptions = {
	readonly timeoutMs?: number;
	readonly maxResponseBytes?: number;
};

const DEFAULT_CALL: Required<ApiCallOptions> = {
	timeoutMs: 15_000,
	maxResponseBytes: 256 * 1024,
};

function authorizedRequest(
	credential: SponsoringCredential,
	init: {
		readonly method: TransportRequest["method"];
		readonly url: string;
		readonly body?: string;
	},
	options: ApiCallOptions,
): TransportRequest {
	return {
		method: init.method,
		url: init.url,
		headers: {
			// The one place the value is exposed. It never reaches a template
			// literal that could end up in output.
			authorization: `Bearer ${credential.token.expose()}`,
			accept: "application/json",
			...(init.body !== undefined
				? { "content-type": "application/json" }
				: undefined),
		},
		...(init.body !== undefined ? { body: init.body } : undefined),
		timeoutMs: options.timeoutMs ?? DEFAULT_CALL.timeoutMs,
		maxResponseBytes: options.maxResponseBytes ?? DEFAULT_CALL.maxResponseBytes,
	};
}

function retryAfterMs(
	headers: Readonly<Record<string, string>>,
): number | undefined {
	const raw = headers["retry-after"];
	if (raw === undefined) return undefined;
	const seconds = Number(raw);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

function parseJsonBody(body: string, operation: string): JsonObject {
	const parsed = parseJsonValue(body);
	if (!isJsonObject(parsed)) {
		throw new VercelProviderError(
			"PROVIDER_CONTRACT_CHANGED",
			`${operation} returned a body that is not a JSON object`,
			{ detail: { operation, preview: redactProviderText(body, 80) } },
		);
	}
	return parsed;
}

function requireString(
	body: JsonObject,
	key: string,
	operation: string,
): string {
	const value = Object.hasOwn(body, key) ? body[key] : undefined;
	if (!isJsonString(value) || value.length === 0) {
		throw new VercelProviderError(
			"PROVIDER_CONTRACT_CHANGED",
			`${operation} response is missing the documented ${key} field`,
			{ detail: { operation, field: key } },
		);
	}
	return value;
}

/**
 * The transfer code, kept as a {@link SecretValue}.
 *
 * The code is the whole claim: whoever holds it can take the project and its
 * database. Returning a bare string here is how it ends up in a log.
 */
export type ProjectTransferRequest = {
	readonly code: SecretValue;
	readonly expiresAt: number;
};

/** Parse-don't-validate boundary for a returned transfer code. */
function sealTransferCode(code: string, projectId: string): SecretValue {
	const slug = projectId.replace(/[^A-Za-z0-9._~-]/gu, "-").slice(0, 96);
	// A locator, not a value: the ref names where the code is custodied.
	const ref = parseSecretRef(
		`hobo-token://vercel/project-transfer/${slug || "project"}`,
	);
	return new SecretValue(ref, code);
}

export type CreateTransferRequestInput = {
	readonly projectId: string;
	readonly teamId?: string;
	/** When set, Vercel signs an acceptance webhook with HMAC-SHA256. */
	readonly callbackUrl?: string;
	readonly callbackSecret?: SecretValue;
	/** Instant the request was issued, used with the documented 24 hour TTL. */
	readonly issuedAt: number;
};

/**
 * `POST /projects/{idOrName}/transfer-request`.
 *
 * Returns a code valid for 24 hours (documented). A 5xx or dropped connection
 * here is ambiguous — the request may have been created and the code lost — so
 * recovery is {@link observeOrAdoptProject} followed by a fresh request rather
 * than a blind retry that assumes failure.
 */
export async function createProjectTransferRequest(
	transport: VercelTransport,
	credential: SponsoringCredential,
	input: CreateTransferRequestInput,
	options: ApiCallOptions = {},
): Promise<ProjectTransferRequest> {
	const operation = "createProjectTransferRequest";
	const query =
		input.teamId === undefined
			? ""
			: `?teamId=${encodeURIComponent(input.teamId)}`;
	const body = JSON.stringify({
		...(input.callbackUrl !== undefined
			? { callbackUrl: input.callbackUrl }
			: undefined),
		...(input.callbackSecret !== undefined
			? { callbackSecret: input.callbackSecret.expose() }
			: undefined),
	});
	const response = await transport.request(
		authorizedRequest(
			credential,
			{
				method: "POST",
				url: `${VERCEL_API_BASE}/projects/${encodeURIComponent(input.projectId)}/transfer-request${query}`,
				body,
			},
			options,
		),
	);
	if (response.status !== 200) {
		const retryAfter = retryAfterMs(response.headers);
		throw providerErrorForStatus(response.status, {
			method: "POST",
			operation,
			body: response.body,
			...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : undefined),
		});
	}
	const parsed = parseJsonBody(response.body, operation);
	const code = requireString(parsed, "code", operation);
	return {
		code: sealTransferCode(code, input.projectId),
		expiresAt: input.issuedAt + 24 * 60 * 60 * 1000,
	};
}

// parallel-type-allowed: the proto VercelProjectView is the design-time contract view and this package wires no buf codegen; the TypeScript form is what `getProject` constructs after parsing, where every field is already proven non-empty, so an absent accountId is unrepresentable rather than an empty string.
export type VercelProjectView = {
	readonly id: string;
	readonly name: string;
	readonly accountId: string;
};

/** `GET /v9/projects/{idOrName}`. `accountId` is the ownership fact. */
export async function getProject(
	transport: VercelTransport,
	credential: SponsoringCredential,
	input: { readonly projectId: string; readonly teamId?: string },
	options: ApiCallOptions = {},
): Promise<VercelProjectView> {
	return projectView(
		await readProject(transport, credential, input, options),
		"getProject",
	);
}

function projectView(parsed: JsonObject, operation: string): VercelProjectView {
	return {
		id: requireString(parsed, "id", operation),
		name: requireString(parsed, "name", operation),
		accountId: requireString(parsed, "accountId", operation),
	};
}

async function readProject(
	transport: VercelTransport,
	credential: SponsoringCredential,
	input: { readonly projectId: string; readonly teamId?: string },
	options: ApiCallOptions,
): Promise<JsonObject> {
	const operation = "getProject";
	const query =
		input.teamId === undefined
			? ""
			: `?teamId=${encodeURIComponent(input.teamId)}`;
	const response = await transport.request(
		authorizedRequest(
			credential,
			{
				method: "GET",
				url: `${VERCEL_API_BASE}/v9/projects/${encodeURIComponent(input.projectId)}${query}`,
			},
			options,
		),
	);
	if (response.status !== 200) {
		const retryAfter = retryAfterMs(response.headers);
		throw providerErrorForStatus(response.status, {
			method: "GET",
			operation,
			body: response.body,
			...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : undefined),
		});
	}
	return parseJsonBody(response.body, operation);
}

export type ProjectObservation =
	| { readonly state: "owned-by-sponsor"; readonly accountId: string }
	| {
			readonly state: "transferring";
			readonly accountId: string;
			readonly targetAccountId?: string;
	  }
	| { readonly state: "already-transferred"; readonly accountId: string }
	| { readonly state: "unreachable-by-sponsor" };

/**
 * The observe/adopt step after an ambiguous mutation.
 */
export async function observeOrAdoptProject(
	transport: VercelTransport,
	credential: SponsoringCredential,
	input: { readonly projectId: string; readonly teamId?: string },
	options: ApiCallOptions = {},
): Promise<ProjectObservation> {
	try {
		const operation = "observeOrAdoptProject";
		const project = await readProject(transport, credential, input, options);
		const { accountId } = projectView(project, operation);
		const transfer = runningTransfer(project, accountId, operation);
		if (transfer !== undefined)
			return { state: "transferring", accountId, ...transfer };
		return accountId === credential.sponsorAccountId
			? { state: "owned-by-sponsor", accountId }
			: { state: "already-transferred", accountId };
	} catch (error) {
		if (
			error instanceof VercelProviderError &&
			error.code === "PROVIDER_AUTH_FAILED"
		) {
			return { state: "unreachable-by-sponsor" };
		}
		throw error;
	}
}

export const SPONSORED_PROJECT_REMOVAL_DELAY_MS = 60 * 60_000;

const STALLED_TRANSFER_MS = 24 * 60 * 60_000;

export type RemoveSponsoredProjectInput = {
	readonly projectId: string;
	readonly lastTransferCodeExpiresAt: number;
	readonly nowMs: number;
};

export type SponsoredProjectRemoval = "removed" | "claimed" | "not-visible";

function laterError(
	message: string,
	options: { readonly status?: number; readonly retryable?: boolean } = {},
) {
	const { status, retryable = true } = options;
	return new VercelProviderError("PROVIDER_OPERATION_AMBIGUOUS", message, {
		retryable,
		detail: {
			operation: "removeSponsoredProject",
			...(status === undefined ? undefined : { status }),
		},
	});
}

function transferField<T extends JsonValue>(
	project: JsonObject,
	field: string,
	operation: string,
	accepts: (value: JsonValue | undefined) => value is T,
): T | undefined {
	const value = Object.hasOwn(project, field) ? project[field] : undefined;
	if (value === undefined || value === null) return undefined;
	if (accepts(value)) return value;
	throw new VercelProviderError(
		"PROVIDER_CONTRACT_CHANGED",
		`vercel returned an unreadable ${field}`,
		{ detail: { operation, field } },
	);
}

function runningTransfer(
	project: JsonObject,
	accountId: string,
	operation: string,
): { readonly targetAccountId?: string } | undefined {
	const started = transferField(
		project,
		"transferStartedAt",
		operation,
		isJsonNumber,
	);
	const completed = transferField(
		project,
		"transferCompletedAt",
		operation,
		isJsonNumber,
	);
	const targetAccountId = transferField(
		project,
		"transferToAccountId",
		operation,
		isJsonString,
	);
	const running =
		(started ?? 0) > (completed ?? 0) ||
		(targetAccountId !== undefined && targetAccountId !== accountId);
	if (!running) return undefined;
	return targetAccountId === undefined ? {} : { targetAccountId };
}

async function visibleProject(
	transport: VercelTransport,
	credential: SponsoringCredential,
	projectId: string,
	options: ApiCallOptions,
): Promise<JsonObject | undefined> {
	try {
		return await readProject(
			transport,
			credential,
			{ projectId, teamId: credential.sponsorAccountId },
			options,
		);
	} catch (error) {
		if (
			error instanceof VercelProviderError &&
			(error.detail.status === 404 || error.detail.status === 410)
		)
			return undefined;
		throw error;
	}
}

export async function removeSponsoredProject(
	transport: VercelTransport,
	credential: SponsoringCredential,
	input: RemoveSponsoredProjectInput,
	options: ApiCallOptions = {},
): Promise<SponsoredProjectRemoval> {
	const operation = "removeSponsoredProject";
	const { projectId, lastTransferCodeExpiresAt, nowMs } = input;
	const { sponsorAccountId } = credential;
	if (
		!(nowMs >= lastTransferCodeExpiresAt + SPONSORED_PROJECT_REMOVAL_DELAY_MS)
	)
		throw laterError(`project ${projectId} can still be claimed`);
	const project = await visibleProject(
		transport,
		credential,
		projectId,
		options,
	);
	if (project === undefined) return "not-visible";
	if (requireString(project, "id", operation) !== projectId)
		throw new VercelProviderError(
			"PROVIDER_CONTRACT_CHANGED",
			`vercel answered with another project when ${projectId} was requested`,
			{ detail: { operation } },
		);
	if (requireString(project, "accountId", operation) !== sponsorAccountId)
		return "claimed";
	if (runningTransfer(project, sponsorAccountId, operation) !== undefined) {
		const { transferStartedAt: started } = project;
		const stalled =
			isJsonNumber(started) && nowMs - started > STALLED_TRANSFER_MS;
		throw laterError(
			stalled
				? `the transfer of project ${projectId} has not finished after a day; check it in Vercel`
				: `project ${projectId} is moving to its new owner`,
			{ retryable: !stalled },
		);
	}
	const { status, body } = await transport
		.request(
			authorizedRequest(
				credential,
				{
					method: "DELETE",
					url: `${VERCEL_API_BASE}/v9/projects/${encodeURIComponent(projectId)}?teamId=${encodeURIComponent(sponsorAccountId)}`,
				},
				options,
			),
		)
		.catch((error) => {
			if (
				error instanceof VercelProviderError &&
				error.code === "PROVIDER_OPERATION_AMBIGUOUS"
			)
				throw laterError(`the deletion of project ${projectId} is unknown`);
			throw error;
		});
	if (status === 404 || status === 410) return "not-visible";
	if (status === 409 || status >= 500)
		throw laterError(`vercel did not confirm deleting project ${projectId}`, {
			status,
		});
	if (status !== 204)
		throw providerErrorForStatus(status, { method: "DELETE", operation, body });
	const remaining = await visibleProject(
		transport,
		credential,
		projectId,
		options,
	).catch(() => {
		throw laterError(
			`vercel accepted deleting project ${projectId}, but reading it again failed`,
		);
	});
	if (remaining) throw laterError(`vercel still returns project ${projectId}`);
	return "removed";
}

export async function revokeSponsoringToken(
	transport: VercelTransport,
	credential: SponsoringCredential,
	input: { readonly tokenId: string },
	options: ApiCallOptions = {},
): Promise<RevocationOutcome> {
	const operation = "revokeSponsoringToken";
	const response = await transport.request(
		authorizedRequest(
			credential,
			{
				method: "DELETE",
				url: `${VERCEL_API_BASE}/v3/user/tokens/${encodeURIComponent(input.tokenId)}`,
			},
			options,
		),
	);
	if (response.status === 404) {
		return revocationUnknown(
			`Vercel answered 404 for token ${input.tokenId}; the token may belong to another credential`,
		);
	}
	if (response.status !== 200) {
		throw providerErrorForStatus(response.status, {
			method: "DELETE",
			operation,
			body: response.body,
		});
	}
	const parsed = parseJsonBody(response.body, operation);
	const tokenId = requireString(parsed, "tokenId", operation);
	return tokenId === input.tokenId
		? revoked(providerIssuedId(tokenId))
		: revocationUnknown(
				`Vercel confirmed token ${tokenId} when ${input.tokenId} was revoked`,
			);
}

/**
 * Deployment creation as an injected port.
 *
 * A host that has read the current `POST /files` / `POST /deployments` contract
 * supplies this; the strategy above only needs the resulting project identity.
 */
export interface SponsoredDeploymentPort {
	createSponsoredDeployment(input: {
		readonly projectName: string;
		readonly sponsorAccountId: string;
		readonly idempotencyKey: string;
	}): Promise<{
		readonly projectId: string;
		readonly deploymentId: string;
		readonly primaryUrl: string;
	}>;
}
