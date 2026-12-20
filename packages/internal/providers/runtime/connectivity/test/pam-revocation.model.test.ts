import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RevocationUnconfirmedError } from "@hobo/core/revocation";
import { loadPactDirectory } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { requirePact } from "../contracts/helpers/pact-fetch.js";
import {
	createBoundaryPamGateway,
	mintElevatedAccessCapability,
	type PrivilegedAccessGatewayHandle,
} from "../src/index.js";
import { createTestElevatedIssuer } from "./support/elevated-issuer.js";

const ISSUER = createTestElevatedIssuer();
const TRUST = { issuer: ISSUER.issuerUrl, verify: ISSUER.verify };
const TARGET = "ttcp_1234567890";
const CHECK = { seed: 1228, numRuns: 60 };
const BOUNDARY = requirePact(
	await loadPactDirectory(
		join(dirname(fileURLToPath(import.meta.url)), "../contracts/pam"),
	),
	"BoundaryControllerApi",
);
const AUTHORIZE = `POST /v1/targets/${TARGET}:authorize-session`;
const READ = "GET /v1/sessions/s_1234567890";
const CANCEL = "POST /v1/sessions/s_1234567890:cancel";
const UNKNOWN = "read a session id the controller does not know";
const LIVE: PactLifecycle = {
	initial: "active",
	created: "active",
	creates: [AUTHORIZE],
	answers: { canceling: { [READ]: "read a session that already terminated" } },
	transitions: { [CANCEL]: "canceling" },
};
const HIDDEN: PactLifecycle = {
	initial: "hidden",
	created: "hidden",
	creates: [],
	answers: { hidden: { [READ]: UNKNOWN, [CANCEL]: UNKNOWN } },
	transitions: {},
};

const opened: PactWorld[] = [];

afterEach(() => {
	for (const world of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

function world(lifecycle?: PactLifecycle): PactWorld {
	const replay = pactBackedTransport(BOUNDARY, lifecycle ? { lifecycle } : {});
	opened.push(replay);
	return replay;
}

type RemoteSession = { readonly live: PactWorld; hidden?: PactWorld };

function createBoundaryReplay() {
	const sessions = new Map<string, RemoteSession>();
	let granting: PactWorld | undefined;
	let focused: RemoteSession | undefined;
	let failNextCancel = false;
	const answeredBy = (pathname: string): PactWorld => {
		if (pathname.endsWith(":authorize-session") && granting) return granting;
		if (focused) return focused.hidden ?? focused.live;
		throw new Error(`no Boundary session is in focus for ${pathname}`);
	};
	const fetchImpl: typeof fetch = async (input, init) => {
		const { pathname } = new URL(String(input));
		if (failNextCancel && pathname.endsWith(":cancel")) {
			failNextCancel = false;
			const recorded = await world().fetchImpl(input, init);
			return new Response(await recorded.text(), {
				status: 500,
				headers: recorded.headers,
			});
		}
		return answeredBy(pathname).fetchImpl(input, init);
	};
	return {
		fetchImpl,
		async granting<T>(grant: () => Promise<T>) {
			granting = world(LIVE);
			const live = granting;
			try {
				return { result: await grant(), live };
			} finally {
				granting = undefined;
			}
		},
		bind(sessionId: string, live: PactWorld) {
			sessions.set(sessionId, { live });
		},
		async focus<T>(sessionId: string, act: () => Promise<T>) {
			focused = sessions.get(sessionId);
			try {
				return await act();
			} finally {
				focused = undefined;
			}
		},
		isLive: (sessionId: string) =>
			sessions.get(sessionId)?.live.state() === "active",
		hide(sessionId: string) {
			const session = sessions.get(sessionId);
			if (session) session.hidden = world(HIDDEN);
		},
		failNextCancel() {
			failNextCancel = true;
		},
	};
}

type BoundaryReplay = ReturnType<typeof createBoundaryReplay>;

type Caller = {
	readonly end: (sessionId: string) => Promise<void>;
	readonly listed: () => readonly string[];
};

type Real = Caller & {
	readonly gateway: PrivilegedAccessGatewayHandle;
	readonly provider: BoundaryReplay;
};

type Model = {
	readonly granted: string[];
	readonly issued: string[];
};

function assertNoSilentAccess(model: Model, real: Real) {
	const listed = new Set(real.listed());
	for (const sessionId of model.issued) {
		if (!listed.has(sessionId))
			expect(real.provider.isLive(sessionId)).toBe(false);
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
		const { result: session, live } = await real.provider.granting(() =>
			real.gateway.brokerSession({
				subject: "user:alice",
				target: TARGET,
				preferSecretless: true,
				elevatedToken: elevated.token,
			}),
		);
		real.provider.bind(session.sessionId, live);
		model.granted.push(session.sessionId);
		model.issued.push(session.sessionId);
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
		await real.provider
			.focus(sessionId, () => real.end(sessionId))
			.then(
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
		real.provider.hide(model.granted[this.pick % model.granted.length] ?? "");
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
	const provider = createBoundaryReplay();
	const gateway = createBoundaryPamGateway({
		isolationClass: "staging",
		elevatedTrust: TRUST,
		transport: {
			endpoint: "https://boundary.example.test",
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
			() => ({ model: { granted: [], issued: [] }, real }),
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
