import {
	alreadyGone,
	type ProviderIssuedId,
	providerIssuedId,
	type RevocationOutcome,
	revocationFromStatus,
	revocationUnknown,
} from "@hobo/core/revocation";
import {
	isJsonNumber,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/fleet-network/json";
import type { PamKind, SessionHandle } from "./types.js";

export type RemotePamKind = Extract<PamKind, "boundary" | "jumpserver">;

export function isRemotePamKind(kind: PamKind): kind is RemotePamKind {
	return kind === "boundary" || kind === "jumpserver";
}

export type RemoteSessionResult = Readonly<{
	remoteSessionId: ProviderIssuedId;
	authorization: string;
	expiresAt: string;
}>;

export type RemoteSessionRequest = Readonly<{
	subject: string;
	target: string;
	ttlSeconds: number;
}>;

export type RemoteTransport = {
	readonly kind: RemotePamKind;
	readonly endpoint: string;
	authorizeSession(input: RemoteSessionRequest): Promise<RemoteSessionResult>;
	revokeSession(remoteSessionId: ProviderIssuedId): Promise<RevocationOutcome>;
};

const JUMPSERVER_INPUT_ACCOUNT = "@INPUT";
const JUMPSERVER_CONNECT_METHOD = "web_cli";
const BOUNDARY_ENDED_STATUSES = new Set(["canceling", "terminated"]);

type RemoteResponse = Readonly<{
	status: number;
	text: string;
	json: JsonObject;
}>;

function remoteError(
	kind: RemotePamKind,
	what: string,
	status: number,
	detail: string,
): Error {
	return Object.assign(
		new Error(
			`pam remote ${kind} ${what} failed (${status}): ${detail.slice(0, 200)}`,
		),
		{ code: "pam-remote-error", status },
	);
}

function ownField(json: JsonObject, field: string): JsonValue | undefined {
	return Object.hasOwn(json, field) ? json[field] : undefined;
}

function requiredString(
	kind: RemotePamKind,
	what: string,
	json: JsonObject,
	field: string,
): string {
	const value = ownField(json, field);
	if (isJsonString(value) && value.length > 0) return value;
	throw Object.assign(
		new Error(`pam remote ${kind} ${what} answered without ${field}`),
		{ code: "pam-remote-error", status: 200 },
	);
}

export function createRemoteTransport(input: {
	readonly kind: RemotePamKind;
	readonly endpoint: string;
	readonly authToken: string;
	readonly fetchImpl?: typeof fetch;
}): RemoteTransport {
	const fetchImpl = input.fetchImpl ?? fetch;
	const base = input.endpoint.replace(/\/$/, "");
	const kind = input.kind;

	async function call(
		method: "GET" | "POST" | "PATCH",
		path: string,
		body?: JsonObject,
	): Promise<RemoteResponse> {
		const res = await fetchImpl(`${base}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${input.authToken}`,
				accept: "application/json",
				...(body !== undefined
					? { "content-type": "application/json" }
					: undefined),
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : undefined),
		});
		const text = await res.text().catch(() => "");
		return { status: res.status, text, json: parseJsonObject(text) };
	}

	async function authorizeOrThrow(
		path: string,
		body: JsonObject,
	): Promise<JsonObject> {
		const res = await call("POST", path, body);
		if (res.status < 200 || res.status >= 300) {
			throw remoteError(kind, `POST ${path}`, res.status, res.text);
		}
		return res.json;
	}

	function fallbackExpiry(ttlSeconds: number): string {
		return new Date(Date.now() + ttlSeconds * 1000).toISOString();
	}

	function statedExpiry(
		json: JsonObject,
		field: string,
		ttlSeconds: number,
	): string {
		const value = ownField(json, field);
		const stated = isJsonString(value) ? Date.parse(value) : Number.NaN;
		return Number.isNaN(stated)
			? fallbackExpiry(ttlSeconds)
			: new Date(stated).toISOString();
	}

	async function authorizeBoundary(
		req: RemoteSessionRequest,
	): Promise<RemoteSessionResult> {
		const what = "authorize-session";
		const json = await authorizeOrThrow(
			`/v1/targets/${encodeURIComponent(req.target)}:authorize-session`,
			{},
		);
		return {
			remoteSessionId: providerIssuedId(
				requiredString(kind, what, json, "session_id"),
			),
			authorization: requiredString(kind, what, json, "authorization_token"),
			expiresAt: statedExpiry(json, "expiration", req.ttlSeconds),
		};
	}

	async function authorizeJumpServer(
		req: RemoteSessionRequest,
	): Promise<RemoteSessionResult> {
		const what = "connection-token";
		const json = await authorizeOrThrow(
			"/api/v1/authentication/connection-token/",
			{
				asset: req.target,
				account: JUMPSERVER_INPUT_ACCOUNT,
				input_username: req.subject,
				connect_method: JUMPSERVER_CONNECT_METHOD,
			},
		);
		return {
			remoteSessionId: providerIssuedId(requiredString(kind, what, json, "id")),
			authorization: requiredString(kind, what, json, "value"),
			expiresAt: statedExpiry(json, "date_expired", req.ttlSeconds),
		};
	}

	async function revokeBoundary(
		id: ProviderIssuedId,
	): Promise<RevocationOutcome> {
		const path = `/v1/sessions/${encodeURIComponent(id)}`;
		const session = await call("GET", path);
		if (session.status !== 200) {
			return revocationUnknown(
				`boundary GET ${path} answered ${session.status}; documented success is 200`,
			);
		}
		const status = ownField(session.json, "status");
		if (isJsonString(status) && BOUNDARY_ENDED_STATUSES.has(status)) {
			return alreadyGone(id, `boundary session status ${status}`);
		}
		const version = ownField(session.json, "version");
		if (!isJsonNumber(version)) {
			return revocationUnknown(`boundary GET ${path} answered without version`);
		}
		const cancelled = await call("POST", `${path}:cancel`, { version });
		return revocationFromStatus(id, cancelled.status, [200]);
	}

	async function revokeJumpServer(
		id: ProviderIssuedId,
	): Promise<RevocationOutcome> {
		const expired = await call(
			"PATCH",
			`/api/v1/authentication/connection-token/${encodeURIComponent(id)}/expire/`,
		);
		return revocationFromStatus(id, expired.status, [204]);
	}

	return {
		kind,
		endpoint: base,
		authorizeSession(req) {
			return kind === "boundary"
				? authorizeBoundary(req)
				: authorizeJumpServer(req);
		},
		revokeSession(remoteSessionId) {
			return kind === "boundary"
				? revokeBoundary(remoteSessionId)
				: revokeJumpServer(remoteSessionId);
		},
	};
}

export function mergeRemoteIntoHandle(input: {
	readonly local: SessionHandle;
	readonly remote: RemoteSessionResult;
}): SessionHandle {
	return Object.freeze({
		...input.local,
		credentialRef: `${input.local.credentialRef}?remote=${encodeURIComponent(input.remote.remoteSessionId)}`,
		expiresAt:
			Date.parse(input.remote.expiresAt) < Date.parse(input.local.expiresAt)
				? input.remote.expiresAt
				: input.local.expiresAt,
	});
}
