import { RevocationUnconfirmedError } from "@hobo/core/revocation";
import type { JsonObject } from "@hobo/fleet-network/json";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	createBoundaryPamGateway,
	mintElevatedAccessCapability,
	type PrivilegedAccessGatewayHandle,
} from "../src/index.js";
import { createTestElevatedIssuer } from "./support/elevated-issuer.js";

const ISSUER = createTestElevatedIssuer();
const TRUST = { issuer: ISSUER.issuerUrl, verify: ISSUER.verify };
const ENDPOINT = "https://boundary.example.test";
const TARGET = "ttcp_1234567890";
const SESSION_ROUTE = /^\/v1\/sessions\/([^/:]+)(:cancel)?$/u;
const AUTHORIZE_ROUTE = `/v1/targets/${TARGET}:authorize-session`;
const CHECK = { seed: 1228, numRuns: 60 };

type ProviderSession = { version: number; status: string; hidden: boolean };

function json(status: number, body: JsonObject): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function createBoundarySimulator() {
	const sessions = new Map<string, ProviderSession>();
	let failNextCancel = false;
	const notFound = () =>
		json(404, { kind: "NotFound", message: "Resource not found." });
	const fetchImpl: typeof fetch = async (url, init) => {
		const { pathname } = new URL(String(url));
		const method = init?.method ?? "GET";
		if (method === "POST" && pathname === AUTHORIZE_ROUTE) {
			const id = `s_${String(sessions.size + 1).padStart(10, "0")}`;
			sessions.set(id, { version: 1, status: "active", hidden: false });
			return json(200, {
				session_id: id,
				authorization_token: `token-${id}`,
				expiration: "2030-01-01T08:00:00Z",
			});
		}
		const route = SESSION_ROUTE.exec(pathname);
		const session = route ? sessions.get(route[1] ?? "") : undefined;
		if (route === null || session === undefined || session.hidden)
			return notFound();
		if (method === "GET" && route[2] === undefined)
			return json(200, {
				id: route[1],
				version: session.version,
				status: session.status,
			});
		if (method === "POST" && route[2] === ":cancel") {
			if (failNextCancel) {
				failNextCancel = false;
				return json(500, { kind: "Internal", message: "boom" });
			}
			const body: { version?: number } = JSON.parse(String(init?.body));
			if (body.version !== session.version)
				return json(400, { kind: "InvalidArgument", message: "version" });
			session.version += 1;
			session.status = "canceling";
			return json(200, { id: route[1], status: session.status });
		}
		return notFound();
	};
	return {
		fetchImpl,
		isLive: (id: string) => sessions.get(id)?.status === "active",
		hide(id: string) {
			const session = sessions.get(id);
			if (session) session.hidden = true;
		},
		failNextCancel() {
			failNextCancel = true;
		},
	};
}

type Simulator = ReturnType<typeof createBoundarySimulator>;

type Caller = {
	readonly end: (sessionId: string) => Promise<void>;
	readonly listed: () => readonly string[];
};

type Real = Caller & {
	readonly gateway: PrivilegedAccessGatewayHandle;
	readonly provider: Simulator;
};

type Model = {
	readonly granted: string[];
	readonly remoteOf: Map<string, string>;
};

function remoteIdOf(gateway: PrivilegedAccessGatewayHandle, id: string) {
	const credentialRef = gateway
		.listSessions()
		.find((session) => session.sessionId === id)?.credentialRef;
	return decodeURIComponent(credentialRef?.split("remote=")[1] ?? "");
}

function assertNoSilentAccess(model: Model, real: Real) {
	const listed = new Set(real.listed());
	for (const [sessionId, remoteId] of model.remoteOf) {
		if (!listed.has(sessionId))
			expect(real.provider.isLive(remoteId)).toBe(false);
	}
}

class Grant implements fc.AsyncCommand<Model, Real> {
	check() {
		return true;
	}
	async run(model: Model, real: Real) {
		const elevated = await mintElevatedAccessCapability({
			subject: "user:alice",
			isolationClass: "staging",
			issuedBy: "cp",
			evidence: { kind: "lower-env-authn", ref: "x" },
			issuer: ISSUER,
		});
		const session = await real.gateway.brokerSession({
			subject: "user:alice",
			target: TARGET,
			preferSecretless: true,
			elevatedToken: elevated.token,
		});
		model.granted.push(session.sessionId);
		model.remoteOf.set(
			session.sessionId,
			remoteIdOf(real.gateway, session.sessionId),
		);
		assertNoSilentAccess(model, real);
	}
	toString() {
		return "grant";
	}
}

class Revoke implements fc.AsyncCommand<Model, Real> {
	constructor(readonly pick: number) {}
	check(model: Readonly<Model>) {
		return model.granted.length > 0;
	}
	async run(model: Model, real: Real) {
		const sessionId = model.granted[this.pick % model.granted.length] ?? "";
		await real.end(sessionId).then(
			() => undefined,
			(error: RevocationUnconfirmedError) => {
				expect(error).toBeInstanceOf(RevocationUnconfirmedError);
			},
		);
		if (!real.listed().includes(sessionId))
			model.granted.splice(model.granted.indexOf(sessionId), 1);
		assertNoSilentAccess(model, real);
	}
	toString() {
		return `revoke(${this.pick})`;
	}
}

class Hide implements fc.AsyncCommand<Model, Real> {
	constructor(readonly pick: number) {}
	check(model: Readonly<Model>) {
		return model.granted.length > 0;
	}
	async run(model: Model, real: Real) {
		const sessionId = model.granted[this.pick % model.granted.length] ?? "";
		real.provider.hide(model.remoteOf.get(sessionId) ?? "");
		assertNoSilentAccess(model, real);
	}
	toString() {
		return `hide(${this.pick})`;
	}
}

class FailNextCancel implements fc.AsyncCommand<Model, Real> {
	check() {
		return true;
	}
	async run(model: Model, real: Real) {
		real.provider.failNextCancel();
		assertNoSilentAccess(model, real);
	}
	toString() {
		return "fail-next-cancel";
	}
}

const commands = fc.commands([
	fc.constant(new Grant()),
	fc.nat({ max: 7 }).map((pick) => new Revoke(pick)),
	fc.nat({ max: 7 }).map((pick) => new Hide(pick)),
	fc.constant(new FailNextCancel()),
]);

type CallerOf = (gateway: PrivilegedAccessGatewayHandle) => Caller;

async function startReal(callerOf: CallerOf): Promise<Real> {
	const provider = createBoundarySimulator();
	const gateway = createBoundaryPamGateway({
		isolationClass: "staging",
		elevatedTrust: TRUST,
		transport: {
			endpoint: ENDPOINT,
			authToken: "at_1234567890_pam",
			fetchImpl: provider.fetchImpl,
		},
	});
	await gateway.start({
		stationId: "s-stage",
		tenant: "acme",
		isolationClass: "staging",
		trustDomain: "yard.local",
	});
	return { gateway, provider, ...callerOf(gateway) };
}

const listedBy = (gateway: PrivilegedAccessGatewayHandle) =>
	gateway.listSessions().map((session) => session.sessionId);

function property(callerOf: CallerOf) {
	return fc.asyncProperty(commands, async (sequence) => {
		const real = await startReal(callerOf);
		await fc.asyncModelRun(
			() => ({ model: { granted: [], remoteOf: new Map() }, real }),
			sequence,
		);
	});
}

describe("PAM grant, revoke and check", () => {
	it("never drops a session whose remote access is still live", async () => {
		await fc.assert(
			property((gateway) => ({
				end: (id) => gateway.endSession(id),
				listed: () => listedBy(gateway),
			})),
			CHECK,
		);
	});

	it("catches a caller that forgets a session after swallowing its revoke", async () => {
		const forgotten = new Set<string>();
		const result = await fc.check(
			property((gateway) => ({
				end: async (id) => {
					await gateway.endSession(id).catch(() => undefined);
					forgotten.add(id);
				},
				listed: () => listedBy(gateway).filter((id) => !forgotten.has(id)),
			})),
			CHECK,
		);
		expect(result.failed).toBe(true);
	});
});
