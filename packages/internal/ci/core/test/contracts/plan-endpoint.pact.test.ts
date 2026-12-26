import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createBoundedFetchTransport,
	type PlanAdmissionDecision,
	parseTenantId,
} from "@hobo/core";
import { MatchersV3, Pact, Verifier } from "@pact-foundation/pact";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type CiPlanSettlement,
	type CiPlanSpentError,
	createCiPlanClient,
	createCiPlanEndpoint,
} from "../../src/plan-endpoint.js";
import type { SettledCiPlan } from "../../src/tenant-plan.js";
import { servePlanEndpoint } from "../support/plan-host.js";

const PROVIDER = "HoboCiPlanHost";
const TOKEN = "synthetic-plan-token-0123456789abcdef";
const AT = "2026-12-01T00:00:00.000Z";
const tenantId = parseTenantId("acct-1");
const reference = { tenantId, admissionKey: "ci:lease-1" };
const usage = [
	{ eventType: "run.compute", unit: "second", quantity: 300 },
	{ eventType: "resource.egress", unit: "gb", quantity: 0.25 },
] as const;
const settlement: CiPlanSettlement = {
	...reference,
	run: "lease-1",
	resource: "offer-1",
	completedAt: AT,
	computeSeconds: 240,
	egressGb: 0.125,
};
const allowed = {
	verdict: "allow",
	planId: "team",
	planRevision: 1,
	admission: "created",
} as const;
const denied = {
	verdict: "deny",
	code: "plan.limit-exceeded",
	reason: "plan team limits run.compute to 60 second in 2026-12",
} as const;

const admit = (client: SettledCiPlan) =>
	client.admission.admit({
		...reference,
		at: AT,
		usage,
		attribution: { run: "lease-1" },
	});
const admitBody = {
	...reference,
	run: "lease-1",
	at: AT,
	computeSeconds: 300,
	egressGb: 0.25,
};

type Answer = () => Promise<PlanAdmissionDecision>;
const spent: Answer = () =>
	Promise.reject(
		Object.assign(new Error("finished"), { code: "admission-released" }),
	);

const CASES = [
	{
		state: "the plan includes the work",
		decide: async () => allowed,
		description: "admit included work",
		operation: "admit",
		sent: admitBody,
		answer: allowed,
		ask: admit,
		outcome: allowed,
	},
	{
		state: "the plan's limit is reached",
		decide: async () => denied,
		description: "admit work past a limit",
		operation: "admit",
		sent: admitBody,
		answer: denied,
		ask: admit,
		outcome: denied,
	},
	{
		state: "the work is already metered",
		decide: spent,
		description: "admit finished work again",
		operation: "admit",
		sent: admitBody,
		answer: { verdict: "spent" },
		ask: (client: SettledCiPlan) =>
			admit(client).catch(({ code }: CiPlanSpentError) => code),
		outcome: "admission-released",
	},
	{
		state: "the plan includes the work",
		decide: async () => allowed,
		description: "settle finished work",
		operation: "settle",
		sent: settlement,
		answer: { settled: true },
		ask: (client: SettledCiPlan) => client.settle(settlement),
		outcome: undefined,
	},
	{
		state: "the plan includes the work",
		decide: async () => allowed,
		description: "release unused work",
		operation: "release",
		sent: reference,
		answer: { released: MatchersV3.boolean(true) },
		ask: (client: SettledCiPlan) => client.admission.release(reference),
		outcome: true,
	},
] as const;

const clientAt = (origin: string, token = TOKEN) =>
	createCiPlanClient({
		origin,
		token,
		http: createBoundedFetchTransport({ fetchImpl: fetch }),
		nowMs: () => 0,
	});

describe("the CI plan endpoint contract", () => {
	let dir = "";
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "ci-plan-pact-"));
	});
	afterAll(() => rm(dir, { recursive: true, force: true }));

	it.each(CASES)("$description", async (item) => {
		await new Pact({
			consumer: "HoboCiRelay",
			provider: PROVIDER,
			dir,
			logLevel: "error",
		})
			.addInteraction()
			.given(item.state)
			.uponReceiving(item.description)
			.withRequest("POST", `/v1/ci/plan/${item.operation}`, (builder) =>
				builder
					.headers({
						"content-type": "application/json",
						authorization: `Bearer ${TOKEN}`,
					})
					.jsonBody(item.sent),
			)
			.willRespondWith(200, (builder) => builder.jsonBody(item.answer))
			.executeTest(async ({ url }) => {
				expect(await item.ask(clientAt(url))).toEqual(item.outcome);
			});
	});

	it("is met by the endpoint the host serves", async () => {
		let decide: Answer = async () => allowed;
		const metered: string[] = [];
		const host = await servePlanEndpoint(
			createCiPlanEndpoint({
				token: TOKEN,
				onFailure: (operation, message) => {
					throw new Error(`${operation} failed: ${message}`);
				},
				plan: {
					admission: { admit: () => decide(), release: async () => true },
					metering: {
						sinkId: "memory",
						emit: ({ usageKey, eventType, quantity }) => {
							metered.push(`${usageKey} ${eventType} ${quantity}`);
						},
					},
				},
			}),
		);
		vi.stubEnv("HTTPS_PROXY", undefined);
		vi.stubEnv("HTTP_PROXY", undefined);
		try {
			await new Verifier({
				provider: PROVIDER,
				providerBaseUrl: host.origin,
				pactUrls: (await readdir(dir)).map((file) => join(dir, file)),
				logLevel: "error",
				stateHandlers: Object.fromEntries(
					CASES.map((item) => [
						item.state,
						async () => {
							decide = item.decide;
						},
					]),
				),
			}).verifyProvider();
			expect(metered).toEqual([
				"ci:lease-1 run.compute 240",
				"ci:lease-1:egress resource.egress 0.125",
			]);
			await expect(
				clientAt(host.origin, `${TOKEN}x`).admission.release(reference),
			).rejects.toThrow("HTTP 401");
		} finally {
			vi.unstubAllEnvs();
			await host.close();
		}
	});
});
