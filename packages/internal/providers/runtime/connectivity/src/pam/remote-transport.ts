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
	remoteSessionId: string;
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
	revokeSession(remoteSessionId: string): Promise<void>;
};

const JUMPSERVER_INPUT_ACCOUNT = "@INPUT";
const JUMPSERVER_CONNECT_METHOD = "web_cli";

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
		if (!res.ok && res.status !== 404) {
			throw remoteError(kind, `${method} ${path}`, res.status, text);
		}
		return { status: res.status, text, json: parseJsonObject(text) };
	}

	async function authorizeOrThrow(
		path: string,
		body: JsonObject,
	): Promise<JsonObject> {
		const res = await call("POST", path, body);
		if (res.status === 404) {
			throw remoteError(kind, `POST ${path}`, 404, res.text);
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
			remoteSessionId: requiredString(kind, what, json, "session_id"),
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
			remoteSessionId: requiredString(kind, what, json, "id"),
			authorization: requiredString(kind, what, json, "value"),
			expiresAt: statedExpiry(json, "date_expired", req.ttlSeconds),
		};
	}

	async function revokeBoundary(remoteSessionId: string): Promise<void> {
		const path = `/v1/sessions/${encodeURIComponent(remoteSessionId)}`;
		const session = await call("GET", path);
		if (session.status === 404) return;
		const version = session.json.version;
		if (!isJsonNumber(version)) {
			throw Object.assign(
				new Error(`pam remote boundary GET ${path} answered without version`),
				{ code: "pam-remote-error", status: session.status },
			);
		}
		await call("POST", `${path}:cancel`, { version });
	}

	async function revokeJumpServer(remoteSessionId: string): Promise<void> {
		await call(
			"PATCH",
			`/api/v1/authentication/connection-token/${encodeURIComponent(remoteSessionId)}/expire/`,
		);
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
