import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { providerIssuedId } from "@hobo/core/revocation";
import type { JsonObject } from "@hobo/fleet-network/json";
import {
	loadPactDirectory,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { requirePact } from "../../contracts/helpers/pact-fetch.js";
import {
	createRemoteTransport,
	mergeRemoteIntoHandle,
	type RemotePamKind,
} from "../../src/pam/remote-transport.js";

const PAM_PACTS = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pam",
);
const BOUNDARY_TOKEN = "at_1234567890_pam";
const JUMPSERVER_TOKEN = "00000000-0000-4000-8000-0000000000aa";
const BOUNDARY_TARGET = "ttcp_1234567890";
const BOUNDARY_SESSION = providerIssuedId("s_1234567890");
const BOUNDARY_TERMINATED = providerIssuedId("s_1234567891");
const BOUNDARY_UNKNOWN = providerIssuedId("s_0000000404");
const JUMPSERVER_ASSET = "00000000-0000-4000-8000-000000000001";
const JUMPSERVER_TOKEN_ID = providerIssuedId(
	"00000000-0000-4000-8000-0000000000c1",
);
const JUMPSERVER_UNKNOWN_ID = providerIssuedId(
	"00000000-0000-4000-8000-000000000404",
);

type Rewrite = (served: Response) => Response | Promise<Response>;

const pacts: Partial<Record<RemotePamKind, PactDocument>> = {};
const opened: PactWorld[] = [];

beforeAll(async () => {
	const loaded = await loadPactDirectory(PAM_PACTS);
	pacts.boundary = requirePact(loaded, "BoundaryControllerApi");
	pacts.jumpserver = requirePact(loaded, "JumpServerApi");
});

afterEach(() => {
	for (const world of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

function pactFor(kind: RemotePamKind): PactDocument {
	const pact = pacts[kind];
	if (pact === undefined) throw new Error(`no pact loaded for ${kind}`);
	return pact;
}

function remote(
	kind: RemotePamKind,
	options: {
		readonly authToken?: string;
		readonly endpoint?: string;
		readonly rewrites?: Readonly<Record<number, Rewrite>>;
		readonly checked?: boolean;
	} = {},
) {
	const world = pactBackedTransport(pactFor(kind));
	if (options.checked !== false) opened.push(world);
	const rewrites = options.rewrites ?? {};
	const fetchImpl: typeof fetch = async (url, init) => {
		const rewrite = rewrites[world.calls.length + 1];
		const served = await world.fetchImpl(url, init);
		return rewrite === undefined ? served : rewrite(served);
	};
	return {
		world,
		api: createRemoteTransport({
			kind,
			endpoint:
				options.endpoint ??
				(kind === "boundary"
					? "https://boundary.example.com"
					: "https://jumpserver.example.com"),
			authToken:
				options.authToken ??
				(kind === "boundary" ? BOUNDARY_TOKEN : JUMPSERVER_TOKEN),
			fetchImpl,
		}),
	};
}

function replaced(status: number, body: string): Rewrite {
	return () => new Response(body, { status });
}

function withBody(edit: (body: JsonObject) => JsonObject): Rewrite {
	return async (served) =>
		new Response(JSON.stringify(edit(await served.json())), {
			status: served.status,
			headers: { "content-type": "application/json" },
		});
}

function without(field: string): Rewrite {
	return withBody(({ [field]: _dropped, ...rest }) => rest);
}

function header(world: PactWorld, index: number, name: string) {
	return world.calls[index]?.headers?.[name];
}

const boundaryRequest = {
	subject: "alice",
	target: BOUNDARY_TARGET,
	ttlSeconds: 600,
};

const jumpserverRequest = {
	subject: "alice",
	target: JUMPSERVER_ASSET,
	ttlSeconds: 600,
};

describe("transport construction", () => {
	it("reports the kind it speaks", () => {
		expect(remote("boundary", { checked: false }).api.kind).toBe("boundary");
	});

	it("normalizes a trailing slash off the endpoint", async () => {
		const t = remote("boundary", {
			endpoint: "https://boundary.example.com/",
		});
		expect(t.api.endpoint).toBe("https://boundary.example.com");
		await t.api.authorizeSession(boundaryRequest);
		expect(t.world.calls[0]?.path).toBe(
			`/v1/targets/${BOUNDARY_TARGET}:authorize-session`,
		);
	});
});

describe("the request envelope", () => {
	it("bears the control-plane token", async () => {
		const t = remote("boundary");
		await t.api.authorizeSession(boundaryRequest);
		expect(header(t.world, 0, "authorization")).toBe(
			`Bearer ${BOUNDARY_TOKEN}`,
		);
	});

	it("declares and accepts JSON when it sends a body", async () => {
		const t = remote("boundary");
		await t.api.authorizeSession(boundaryRequest);
		expect(header(t.world, 0, "content-type")).toBe("application/json");
		expect(header(t.world, 0, "accept")).toBe("application/json");
	});

	it("sends no content type when it sends no body", async () => {
		const t = remote("jumpserver");
		await t.api.revokeSession(JUMPSERVER_TOKEN_ID);
		expect(header(t.world, 0, "content-type")).toBeUndefined();
	});

	it("names the kind, path and status of a refused authorization", async () => {
		const t = remote("boundary", { authToken: "at_0000000000_revoked" });
		await expect(t.api.authorizeSession(boundaryRequest)).rejects.toThrow(
			/pam remote boundary POST \/v1\/targets\/ttcp_1234567890:authorize-session failed \(401\)/u,
		);
	});

	it("keeps the token out of the failure message", async () => {
		const t = remote("boundary", { authToken: "at_0000000000_revoked" });
		await expect(t.api.authorizeSession(boundaryRequest)).rejects.toThrow(
			expect.objectContaining({
				message: expect.not.stringContaining("at_0000000000_revoked"),
			}),
		);
	});

	it("tags the failure with a stable code and the status", async () => {
		const t = remote("boundary", { rewrites: { 1: replaced(503, "down") } });
		const error = await t.api
			.authorizeSession(boundaryRequest)
			.catch((error: Error & { code?: string; status?: number }) => error);
		expect(error).toMatchObject({ code: "pam-remote-error", status: 503 });
	});

	it("bounds the failure body it quotes", async () => {
		const t = remote("boundary", {
			rewrites: { 1: replaced(500, "x".repeat(4000)) },
		});
		const error = await t.api
			.authorizeSession(boundaryRequest)
			.catch((error: Error) => error);
		expect(error.message.length).toBeLessThan(400);
	});

	it("refuses an unparseable success body instead of minting a session", async () => {
		const t = remote("jumpserver", {
			rewrites: { 1: replaced(201, "<html>maintenance</html>") },
		});
		await expect(t.api.authorizeSession(jumpserverRequest)).rejects.toThrow(
			expect.objectContaining({ code: "pam-remote-error" }),
		);
	});
});

describe("Boundary", () => {
	it("authorizes on the target's authorize-session action with no undocumented fields", async () => {
		const t = remote("boundary");
		await t.api.authorizeSession(boundaryRequest);
		expect(t.world.calls[0]).toMatchObject({
			method: "POST",
			path: `/v1/targets/${BOUNDARY_TARGET}:authorize-session`,
			body: {},
		});
	});

	it("reads the session id, authorization token and expiration it documents", async () => {
		const t = remote("boundary");
		expect(await t.api.authorizeSession(boundaryRequest)).toEqual({
			remoteSessionId: BOUNDARY_SESSION,
			authorization: "boundary-authorization-token",
			expiresAt: "2030-01-01T08:00:00.000Z",
		});
	});

	it("percent-encodes the target in the path", async () => {
		const seen: string[] = [];
		const api = createRemoteTransport({
			kind: "boundary",
			endpoint: "https://boundary.example.com",
			authToken: BOUNDARY_TOKEN,
			fetchImpl: async (url) => {
				seen.push(String(url));
				throw new Error("recorded");
			},
		});
		await expect(
			api.authorizeSession({ ...boundaryRequest, target: "org/db prod" }),
		).rejects.toThrow("recorded");
		expect(seen[0]).toBe(
			"https://boundary.example.com/v1/targets/org%2Fdb%20prod:authorize-session",
		);
	});

	it("refuses an authorization without a session id, since it could never be cancelled", async () => {
		const t = remote("boundary", { rewrites: { 1: without("session_id") } });
		await expect(t.api.authorizeSession(boundaryRequest)).rejects.toThrow(
			/without session_id/u,
		);
	});

	it("refuses an authorization without an authorization token", async () => {
		const t = remote("boundary", {
			rewrites: { 1: without("authorization_token") },
		});
		await expect(t.api.authorizeSession(boundaryRequest)).rejects.toThrow(
			/without authorization_token/u,
		);
	});

	it("computes an expiry from the TTL when none was stated", async () => {
		const t = remote("boundary", { rewrites: { 1: without("expiration") } });
		const result = await t.api.authorizeSession(boundaryRequest);
		const remaining = Date.parse(result.expiresAt) - Date.now();
		expect(remaining).toBeGreaterThan(0);
		expect(remaining).toBeLessThanOrEqual(600_000);
	});

	it("cancels a session at the version it reads first", async () => {
		const t = remote("boundary");
		expect(await t.api.revokeSession(BOUNDARY_SESSION)).toEqual({
			kind: "revoked",
			id: BOUNDARY_SESSION,
		});
		expect(t.world.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			`GET /v1/sessions/${BOUNDARY_SESSION}`,
			`POST /v1/sessions/${BOUNDARY_SESSION}:cancel`,
		]);
		expect(t.world.calls[1]?.body).toEqual({ version: 2 });
	});

	it("confirms a session the controller reports terminated without cancelling it", async () => {
		const t = remote("boundary");
		expect(await t.api.revokeSession(BOUNDARY_TERMINATED)).toEqual({
			kind: "already-gone",
			id: BOUNDARY_TERMINATED,
			evidence: "boundary session status terminated",
		});
		expect(t.world.calls).toHaveLength(1);
	});

	it("leaves a session id the controller does not know unconfirmed", async () => {
		const t = remote("boundary");
		expect(await t.api.revokeSession(BOUNDARY_UNKNOWN)).toEqual({
			kind: "unknown",
			reason: `boundary GET /v1/sessions/${BOUNDARY_UNKNOWN} answered 404; documented success is 200`,
		});
		expect(t.world.calls).toHaveLength(1);
	});

	it("leaves a session whose version it could not read unconfirmed", async () => {
		const t = remote("boundary", { rewrites: { 1: without("version") } });
		expect(await t.api.revokeSession(BOUNDARY_SESSION)).toMatchObject({
			kind: "unknown",
			reason: expect.stringMatching(/without version/u),
		});
		expect(t.world.calls).toHaveLength(1);
	});

	it("leaves a failed cancel unconfirmed, since the session may still be live", async () => {
		const t = remote("boundary", { rewrites: { 2: replaced(500, "boom") } });
		expect(await t.api.revokeSession(BOUNDARY_SESSION)).toEqual({
			kind: "unknown",
			reason: `provider answered 500 for ${BOUNDARY_SESSION}; documented success is 200`,
		});
	});
});

describe("JumpServer", () => {
	it("creates a connection token for the asset with a manually entered account", async () => {
		const t = remote("jumpserver");
		await t.api.authorizeSession(jumpserverRequest);
		expect(t.world.calls[0]).toMatchObject({
			method: "POST",
			path: "/api/v1/authentication/connection-token/",
		});
		expect(t.world.calls[0]?.body).toEqual({
			asset: JUMPSERVER_ASSET,
			account: "@INPUT",
			input_username: "alice",
			connect_method: "web_cli",
		});
	});

	it("reads the token id and value, and states the expiry in ISO form", async () => {
		const t = remote("jumpserver");
		expect(await t.api.authorizeSession(jumpserverRequest)).toEqual({
			remoteSessionId: JUMPSERVER_TOKEN_ID,
			authorization: "jumpserver-connection-token-value",
			expiresAt: "2030-01-01T00:05:00.000Z",
		});
	});

	it("refuses a token without a value", async () => {
		const t = remote("jumpserver", { rewrites: { 1: without("value") } });
		await expect(t.api.authorizeSession(jumpserverRequest)).rejects.toThrow(
			/without value/u,
		);
	});

	it("refuses a token without an id", async () => {
		const t = remote("jumpserver", { rewrites: { 1: without("id") } });
		await expect(t.api.authorizeSession(jumpserverRequest)).rejects.toThrow(
			/without id/u,
		);
	});

	it("revokes by expiring the token, trailing slash and all", async () => {
		const t = remote("jumpserver");
		expect(await t.api.revokeSession(JUMPSERVER_TOKEN_ID)).toEqual({
			kind: "revoked",
			id: JUMPSERVER_TOKEN_ID,
		});
		expect(t.world.calls[0]).toMatchObject({
			method: "PATCH",
			path: `/api/v1/authentication/connection-token/${JUMPSERVER_TOKEN_ID}/expire/`,
		});
	});

	it("leaves a token id the server does not know unconfirmed", async () => {
		const t = remote("jumpserver");
		expect(await t.api.revokeSession(JUMPSERVER_UNKNOWN_ID)).toEqual({
			kind: "unknown",
			reason: `provider answered 404 for ${JUMPSERVER_UNKNOWN_ID}; documented success is 204`,
		});
	});

	it("leaves any other expiry answer unconfirmed", async () => {
		const t = remote("jumpserver", { rewrites: { 1: replaced(500, "boom") } });
		expect(await t.api.revokeSession(JUMPSERVER_TOKEN_ID)).toMatchObject({
			kind: "unknown",
		});
	});

	it("leaves an expiry whose answer body cannot be read unconfirmed", async () => {
		const unreadable: Rewrite = () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new Error("stream closed"));
					},
				}),
				{ status: 502 },
			);
		const t = remote("jumpserver", { rewrites: { 1: unreadable } });
		expect(await t.api.revokeSession(JUMPSERVER_TOKEN_ID)).toMatchObject({
			kind: "unknown",
			reason: expect.stringMatching(/502/u),
		});
	});
});

describe("the pacts catch requests they do not record", () => {
	it("reports a token the pact never recorded as a header mismatch", async () => {
		const t = remote("boundary", {
			authToken: "at_9999999999_unknown",
			checked: false,
		});
		await t.api.authorizeSession(boundaryRequest).catch(() => undefined);
		expect(t.world.fidelityViolations().map((v) => v.kind)).toContain(
			"header-mismatch",
		);
	});

	it("reports an undocumented request body as a body mismatch", async () => {
		const t = remote("jumpserver", { checked: false });
		await t.api
			.authorizeSession({ ...jumpserverRequest, subject: "mallory" })
			.catch(() => undefined);
		expect(t.world.fidelityViolations().map((v) => v.kind)).toContain(
			"body-mismatch",
		);
	});
});

describe("mergeRemoteIntoHandle", () => {
	// SAFETY: assertion required at this I/O or test boundary.
	const local = {
		credentialRef: "hobo-pam://session/local-1",
		expiresAt: "2030-01-01T00:00:00.000Z",
		sessionToken: "signed-locally",
	} as never;

	const remoteResult = (expiresAt: string, remoteSessionId = "r1") => ({
		remoteSessionId,
		authorization: "TOK",
		expiresAt,
	});

	it("binds the remote id into the credential reference", async () => {
		expect(
			mergeRemoteIntoHandle({
				local,
				remote: remoteResult("2030-01-01T00:00:00.000Z"),
			}).credentialRef,
		).toBe("hobo-pam://session/local-1?remote=r1");
	});

	it("percent-encodes the remote id it binds in", () => {
		expect(
			mergeRemoteIntoHandle({
				local,
				remote: remoteResult("2030-01-01T00:00:00.000Z", "a&b=c"),
			}).credentialRef,
		).toContain("a%26b%3Dc");
	});

	it("keeps the locally signed session token", () => {
		expect(
			// SAFETY: assertion required at this I/O or test boundary.
			(
				mergeRemoteIntoHandle({
					local,
					remote: remoteResult("2030-01-01T00:00:00.000Z"),
				}) as JsonObject
			).sessionToken,
		).toBe("signed-locally");
	});

	it("takes the remote expiry when it is the earlier one", () => {
		expect(
			mergeRemoteIntoHandle({
				local,
				remote: remoteResult("2029-01-01T00:00:00.000Z"),
			}).expiresAt,
		).toBe("2029-01-01T00:00:00.000Z");
	});

	it("keeps the local expiry when it is the earlier one", () => {
		expect(
			mergeRemoteIntoHandle({
				local,
				remote: remoteResult("2031-01-01T00:00:00.000Z"),
			}).expiresAt,
		).toBe("2030-01-01T00:00:00.000Z");
	});

	it("keeps the local expiry when the two are equal", () => {
		expect(
			mergeRemoteIntoHandle({
				local,
				remote: remoteResult("2030-01-01T00:00:00.000Z"),
			}).expiresAt,
		).toBe("2030-01-01T00:00:00.000Z");
	});

	it("freezes the merged handle", () => {
		expect(
			Object.isFrozen(
				mergeRemoteIntoHandle({
					local,
					remote: remoteResult("2030-01-01T00:00:00.000Z"),
				}),
			),
		).toBe(true);
	});

	it("leaves the local handle unchanged", () => {
		mergeRemoteIntoHandle({
			local,
			remote: remoteResult("2029-01-01T00:00:00.000Z"),
		});
		// SAFETY: assertion required at this I/O or test boundary.
		expect(local.expiresAt).toBe("2030-01-01T00:00:00.000Z");
	});
});
