import {
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";
import { NeonProviderError, redactProviderText } from "./errors.js";

export const NEON_PROJECT_STATUSES = [
	"unclaimed",
	"pending",
	"accepted",
	"reconciled",
] as const;

export type NeonProjectStatus = (typeof NEON_PROJECT_STATUSES)[number];

export type NeonClaimProgress = Exclude<NeonProjectStatus, "unclaimed">;

export type NeonProjectIdentity = {
	readonly projectId: string;
	readonly identityAssertion: string;
	readonly expiresAtMs: number;
};

export type NeonRegistration = {
	readonly identity: NeonProjectIdentity;
	readonly postgresGranted: boolean;
};

export type NeonDatabaseObservation = {
	readonly projectId: string;
	readonly status: NeonProjectStatus;
	readonly connectionString: string | null;
	readonly expiresAtMs: number;
	readonly expiresAtIso: string;
};

export type NeonClaimCode = {
	readonly claimUrl: string;
	readonly expiresAtMs: number;
	readonly pollIntervalMs: number;
};

export type NeonErrorEnvelope = {
	readonly code: string;
	readonly retryable: boolean;
};

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const TOKEN = /^[A-Za-z0-9._~+/=-]{1,8192}$/u;
const CLAIM_ORIGIN = "https://claimable.neon.tech";

function contractError(message: string, preview?: string): never {
	throw new NeonProviderError("PROVIDER_CONTRACT_CHANGED", message, {
		...(preview === undefined ? undefined : { detail: { preview } }),
	});
}

function parseBody(body: string): JsonObject {
	const decoded = parseJsonValue(body);
	if (!isJsonObject(decoded))
		contractError(
			"Claimable Neon response was not a JSON object",
			redactProviderText(body, 80),
		);
	return decoded;
}

function own(record: JsonObject, key: string): JsonValue | undefined {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

function requireString(
	record: JsonObject,
	key: string,
	maxLength: number,
): string {
	const value = own(record, key);
	if (!isJsonString(value) || value.length === 0 || value.length > maxLength)
		contractError(
			`Claimable Neon response field ${key} is not a bounded string`,
		);
	return value;
}

function requireObject(record: JsonObject, key: string): JsonObject {
	const value = own(record, key);
	if (!isJsonObject(value))
		contractError(`Claimable Neon response field ${key} is not an object`);
	return value;
}

function requireInstantMs(record: JsonObject, key: string): number {
	const parsed = Date.parse(requireString(record, key, 64));
	if (!Number.isFinite(parsed))
		contractError(
			`Claimable Neon response field ${key} is not an ISO 8601 instant`,
		);
	return parsed;
}

function requireSeconds(record: JsonObject, key: string): number {
	const value = own(record, key);
	if (!Number.isSafeInteger(value) || Number(value) <= 0)
		contractError(
			`Claimable Neon response field ${key} is not a number of seconds`,
		);
	return Number(value);
}

function requireToken(record: JsonObject, key: string): string {
	const value = requireString(record, key, 8192);
	if (!TOKEN.test(value))
		contractError(`Claimable Neon response field ${key} is not a token`);
	return value;
}

export function serializeNeonIdentity(identity: NeonProjectIdentity): string {
	return JSON.stringify({
		projectId: identity.projectId,
		identityAssertion: identity.identityAssertion,
		expiresAtMs: identity.expiresAtMs,
	});
}

export function parseNeonIdentity(serialized: string): NeonProjectIdentity {
	const record = parseJsonValue(serialized);
	if (!isJsonObject(record))
		contractError("the saved Neon project identity is not valid");
	const expiresAtMs = own(record, "expiresAtMs");
	if (!Number.isSafeInteger(expiresAtMs) || Number(expiresAtMs) <= 0)
		contractError("the saved Neon project identity has no expiry");
	return {
		projectId: parseNeonProjectId(requireString(record, "projectId", 64)),
		identityAssertion: requireToken(record, "identityAssertion"),
		expiresAtMs: Number(expiresAtMs),
	};
}

export function parseNeonProjectId(value: string): string {
	if (!PROJECT_ID.test(value))
		contractError("Neon project id is not a plain identifier");
	return value;
}

export function parseNeonRegistration(body: string): NeonRegistration {
	const record = parseBody(body);
	const project = requireObject(record, "project");
	const capabilities = own(record, "capabilities");
	if (!Array.isArray(capabilities))
		contractError("Claimable Neon response field capabilities is not a list");
	return {
		identity: {
			projectId: parseNeonProjectId(requireString(project, "id", 64)),
			identityAssertion: requireToken(record, "identity_assertion"),
			expiresAtMs: requireInstantMs(project, "expires_at"),
		},
		postgresGranted: capabilities.some(
			(entry) =>
				isJsonObject(entry) &&
				own(entry, "capability") === "postgres" &&
				own(entry, "granted") === true,
		),
	};
}

export function parseNeonAccessToken(body: string): string {
	const record = parseBody(body);
	if (requireString(record, "token_type", 16).toLowerCase() !== "bearer")
		contractError("Claimable Neon returned a token that is not a bearer token");
	return requireToken(record, "access_token");
}

export function parseNeonCredentials(body: string): NeonDatabaseObservation {
	const record = parseBody(body);
	const expiresAtMs = requireInstantMs(record, "expires_at");
	return {
		projectId: parseNeonProjectId(requireString(record, "project_id", 64)),
		status: "unclaimed",
		connectionString: requireString(record, "database_url", 2048),
		expiresAtMs,
		expiresAtIso: new Date(expiresAtMs).toISOString(),
	};
}

export function parseNeonClaimProgress(body: string): NeonClaimProgress {
	const state = requireString(parseBody(body), "state", 32);
	switch (state) {
		case "pending":
		case "accepted":
		case "reconciled":
			return state;
		default:
			return contractError(
				`Claimable Neon returned unknown claim state ${redactProviderText(state, 32)}`,
			);
	}
}

export function parseNeonClaimCode(body: string, nowMs: number): NeonClaimCode {
	const record = parseBody(body);
	const claimUrl = requireString(record, "verification_uri_complete", 512);
	const parsed = URL.canParse(claimUrl) ? new URL(claimUrl) : undefined;
	if (
		parsed === undefined ||
		parsed.origin !== CLAIM_ORIGIN ||
		parsed.pathname !== "/claim" ||
		parsed.username !== "" ||
		parsed.password !== ""
	)
		contractError(
			"Claimable Neon verification_uri_complete does not point at the official claim page",
		);
	return {
		claimUrl: parsed.toString(),
		expiresAtMs: nowMs + requireSeconds(record, "expires_in") * 1000,
		pollIntervalMs: requireSeconds(record, "interval") * 1000,
	};
}

export function readNeonErrorEnvelope(
	body: string,
): NeonErrorEnvelope | undefined {
	const decoded = parseJsonValue(body);
	const error = isJsonObject(decoded) ? own(decoded, "error") : undefined;
	if (!isJsonObject(error)) return undefined;
	const code = own(error, "code");
	return isJsonString(code) && /^[a-z_]{1,64}$/u.test(code)
		? { code, retryable: own(error, "retryable") === true }
		: undefined;
}
