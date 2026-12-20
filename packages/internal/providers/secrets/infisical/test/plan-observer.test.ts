import type { JsonValue } from "@bufbuild/protobuf";
import type { PactDocument } from "@hobo/testing-contract-harness";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	createInfisicalPlanObserver,
	type InfisicalPlanAttempt,
	type InfisicalPlanLeaseScope,
	oidcAuth,
	parseInfisicalBinding,
	parseInfisicalIdentityId,
} from "../src/index.js";
import {
	loadInfisicalPact,
	pactReplays,
	stateLifecycle,
} from "./support/pact-world.js";

const ORG = "00000000-0000-4000-8000-0000000000a1";
const ROOT_ORG = "00000000-0000-4000-8000-0000000000a0";
const JWT = "fixture-header.fixture-payload.fixture-signature";
const EARLIER_JWT = "fixture-header.fixture-earlier-payload.fixture-signature";
const PROJECT_READ = "GET /api/v1/projects/proj-1";
const PLAN_READ = `GET /api/v1/organizations/${ORG}/plan`;

const identityId = parseInfisicalIdentityId("relay-identity");
const binding = parseInfisicalBinding({
	siteUrl: "https://app.infisical.com",
	projectId: "proj-1",
	environment: "prod",
	secretPath: "/hobo-ci-relay",
});
const expectedScope = {
	tenantId: "tenant-1",
	leaseId: "lease-1",
	siteUrl: binding.siteUrl,
	projectId: binding.projectId,
	organizationId: ORG,
	rootOrganizationId: ROOT_ORG,
	identityId,
};

let pact: PactDocument;
const replays = pactReplays(() => pact);

beforeAll(async () => {
	pact = await loadInfisicalPact("InfisicalOrganizationApi");
});

afterEach(() => replays.assertHonoured());

type Operation = InfisicalPlanAttempt["operation"];

function operationOf(url: URL): Operation {
	if (url.pathname.endsWith("/login")) return "login";
	if (url.pathname.endsWith("/token/revoke")) return "revoke";
	return url.pathname.includes("/projects/") ? "read-project" : "read-plan";
}

function fixture(
	options: {
		state?: "enrolled" | "foreign-project" | "slugless-plan";
		offContractPlan?: JsonValue;
		deny?: readonly Operation[];
		expireBeforeSend?: Operation;
		jwts?: readonly string[];
	} = {},
) {
	const { world, fetch: served } = replays.open({
		lifecycle: stateLifecycle(options.state ?? "enrolled", {
			"foreign-project": {
				[PROJECT_READ]:
					"read the bound project when it belongs to another organization",
			},
			"slugless-plan": {
				[PLAN_READ]:
					"read the organization plan when Infisical answers a plan without a slug",
			},
		}),
	});
	const events: string[] = [];
	const requests: Operation[] = [];
	const jwts = [...(options.jwts ?? [])];
	let leaseValid = true;
	const deny = [...(options.deny ?? [])];
	const send: typeof fetch = async (input, init) => {
		const operation = operationOf(new URL(String(input)));
		requests.push(operation);
		events.push(`send:${operation}`);
		expect(init?.redirect).toBe("error");
		if (operation === "read-plan" && options.offContractPlan !== undefined)
			return Response.json({ plan: options.offContractPlan });
		return served(input, init);
	};
	const observer = createInfisicalPlanObserver({
		client: {
			binding,
			auth: oidcAuth({ identityId, jwt: async () => jwts.shift() ?? JWT }),
			fetch: send,
			now: () => 1_800_000_000_000,
		},
		tenantId: "tenant-1",
		leaseId: "lease-1",
		organizationId: ORG,
		rootOrganizationId: ROOT_ORG,
		async verifyLease(scope: InfisicalPlanLeaseScope) {
			expect(scope).toEqual(expectedScope);
			if (!leaseValid) throw new Error("lease token must stay secret");
		},
		async reserveAttempt(attempt) {
			expect(attempt.scope).toEqual(expectedScope);
			events.push(`reserve:${attempt.operation}`);
			if (deny.includes(attempt.operation))
				throw new Error("budget token must stay secret");
			return async () => {
				events.push(`claim:${attempt.operation}`);
				if (attempt.operation === options.expireBeforeSend) leaseValid = false;
			};
		},
	});
	return { observer, events, requests, world, deny };
}

describe("Infisical organization plan observation", () => {
	it("binds the provider-reported project to the enrolled account and funds each request", async () => {
		const f = fixture();
		const actual = await f.observer.observe();
		expect(actual).toEqual({
			scope: expectedScope,
			slug: "pro",
			limits: { read: 90, write: 120, secrets: 75 },
			observedAtMs: 1_800_000_000_000,
			completedAtMs: 1_800_000_000_000,
			providerFreshness: "unverified",
		});
		expect(f.events).toEqual([
			"reserve:login",
			"claim:login",
			"send:login",
			"reserve:read-project",
			"claim:read-project",
			"send:read-project",
			"reserve:read-plan",
			"claim:read-plan",
			"send:read-plan",
			"reserve:revoke",
			"claim:revoke",
			"send:revoke",
		]);
		expect(f.world.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"POST /api/v1/auth/oidc-auth/login",
			PROJECT_READ,
			PLAN_READ,
			"POST /api/v1/auth/token/revoke",
		]);
	});

	it("rejects a foreign project account without requesting its plan", async () => {
		const f = fixture({ state: "foreign-project" });
		await expect(f.observer.observe()).rejects.toThrow("invalid-response");
		expect(f.requests).toEqual(["login", "read-project", "revoke"]);
	});

	it("does not send after a reservation is denied or the scoped lease expires", async () => {
		const denied = fixture({ deny: ["read-plan"] });
		await expect(denied.observer.observe()).rejects.toThrow(
			"budget-unavailable",
		);
		expect(denied.requests).toEqual(["login", "read-project", "revoke"]);
		const expired = fixture({ expireBeforeSend: "read-project" });
		await expect(expired.observer.observe()).rejects.toMatchObject({
			message: "access token not revoked",
			errors: [{ code: "lease-unverified" }, { code: "lease-unverified" }],
		});
		expect(expired.requests).toEqual(["login"]);
	});

	it("funds a fresh login and every retry after the provider rejects a token", async () => {
		const f = fixture({ jwts: [EARLIER_JWT, JWT] });
		await f.observer.observe();
		expect(f.requests).toEqual([
			"login",
			"read-project",
			"login",
			"read-project",
			"read-plan",
			"revoke",
		]);
		expect(f.events.filter((event) => event.startsWith("claim:"))).toHaveLength(
			6,
		);
		expect(
			f.world.calls.map((call) => call.headers?.authorization ?? "login"),
		).toEqual([
			"login",
			"Bearer fixture-revoked-access-token",
			"login",
			"Bearer fixture-plan-access-token",
			"Bearer fixture-plan-access-token",
			"login",
		]);
	});

	it("keeps its access token while the revoke is unfunded and revokes it on the next observation", async () => {
		const f = fixture({ deny: ["revoke"] });
		await expect(f.observer.observe()).rejects.toThrow("budget-unavailable");
		f.deny.length = 0;
		await f.observer.observe();
		expect(f.requests).toEqual([
			"login",
			"read-project",
			"read-plan",
			"read-project",
			"read-plan",
			"revoke",
		]);
	});

	it("keeps a slugless plan report unverified", async () => {
		const f = fixture({ state: "slugless-plan" });
		expect(await f.observer.observe()).toMatchObject({
			slug: null,
			limits: { read: 60, write: 200, secrets: 60 },
			providerFreshness: "unverified",
		});
	});

	it("refuses negative limits, which the contract does not allow", async () => {
		const malformed = fixture({
			offContractPlan: {
				slug: "pro",
				rateLimits: { readLimit: -1, writeLimit: 2, secretsLimit: 3 },
			},
		});
		await expect(malformed.observer.observe()).rejects.toThrow(
			"invalid-response",
		);
	});
});
