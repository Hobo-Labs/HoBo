import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdContext } from "@hobo/cd-core";
import { type HttpTransport, TRANSPORT_METHODS } from "@hobo/core";
import { MatchersV3, PactV4, Verifier } from "@pact-foundation/pact";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
	createPagerDutyReceiver,
	createPagerDutyRotation,
	PAGERDUTY_HOSTS,
} from "../../src/index.js";
import {
	ADA,
	CONFIG,
	credentials,
	fakePagerDuty,
	GRACE,
	POLICY_ID,
	SERVICE,
} from "../pagerduty.js";

const { boolean, eachLike, integer, like, regex, string } = MatchersV3;
const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const INCIDENT_ID = "PT4KHLK";
const KEY = "cd-escalation-1";
const ctx: CdContext = {
	tenant: "acme",
	principal: { kind: "service", id: "cd" },
	now: () => NOW,
};
const instant = (example: string) =>
	regex("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$", example);
const user = (id: string) => ({
	id: string(id),
	type: regex("^user(_reference)?$", "user_reference"),
});
const reads = {
	Accept: "application/vnd.pagerduty+json;version=2",
	Authorization: "Token token=synthetic-key",
};
const writes = {
	...reads,
	"Content-Type": "application/json",
	From: "responder@example.com",
};
const page = { limit: integer(100), offset: integer(0), more: boolean(false) };
const incident = (status: string, changedBy: string) => ({
	id: string(INCIDENT_ID),
	status: regex("^(triggered|acknowledged|resolved)$", status),
	last_status_change_by: like({ id: SERVICE, type: changedBy }),
	assignments: eachLike({ assignee: user(ADA) }),
});

let directory: string;
let pact: PactV4;
beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-pagerduty-pact-"));
	pact = new PactV4({
		consumer: "hobo-cd-pagerduty",
		provider: "pagerduty-rest-v2",
		dir: directory,
		logLevel: "error",
	});
});
afterAll(() => rm(directory, { recursive: true, force: true }));

function transportTo(origin: string): HttpTransport {
	return async (request) => {
		const url = new URL(request.url);
		expect(url.origin).toBe(`https://${PAGERDUTY_HOSTS.us}`);
		const response = await fetch(`${origin}${url.pathname}${url.search}`, {
			method: request.method,
			headers: request.headers,
			...(request.body === undefined ? undefined : { body: request.body }),
		});
		return {
			status: response.status,
			headers: Object.fromEntries(response.headers),
			body: await response.text(),
		};
	};
}

const deps = (origin: string) => ({
	config: CONFIG,
	credentials,
	http: transportTo(origin),
});
const request = {
	escalationId: KEY,
	idempotencyKey: `${KEY}:1`,
	step: 1,
	responderId: ADA,
	title: "Checkout is failing",
	details: "promotion-1",
};

it("reads who is on call", async () => {
	await pact
		.addInteraction()
		.given("an escalation policy with one person on call")
		.uponReceiving("a request for the current on-calls")
		.withRequest("GET", "/oncalls", (builder) =>
			builder.headers(reads).query({
				"escalation_policy_ids[]": POLICY_ID,
				since: "2026-12-23T12:00:00.000Z",
				until: "2026-12-23T12:01:00.000Z",
				limit: "100",
				offset: "0",
			}),
		)
		.willRespondWith(200, (builder) =>
			builder.jsonBody({
				...page,
				oncalls: eachLike({
					user: user(ADA),
					escalation_level: integer(1),
					start: instant("2026-12-23T00:00:00Z"),
					end: instant("2026-12-24T00:00:00Z"),
				}),
			}),
		)
		.executeTest(async ({ url }) => {
			expect(
				await createPagerDutyRotation(deps(url)).onCall(
					{ rotationId: POLICY_ID, atMs: NOW },
					ctx,
				),
			).toEqual([{ responderId: ADA, level: 1 }]);
		});
});

it("opens one keyed incident for the responder", async () => {
	pact
		.addInteraction()
		.given("no incident with the key")
		.uponReceiving("a search for the incident key")
		.withRequest("GET", "/incidents", (builder) =>
			builder.headers(reads).query({
				incident_key: KEY,
				"service_ids[]": SERVICE,
				date_range: "all",
				limit: "100",
				offset: "0",
			}),
		)
		.willRespondWith(200, (builder) =>
			builder.jsonBody({ ...page, incidents: [] }),
		);
	await pact
		.addInteraction()
		.given("no incident with the key")
		.uponReceiving("a new incident for one person")
		.withRequest("POST", "/incidents", (builder) =>
			builder.headers(writes).jsonBody({
				incident: {
					type: "incident",
					title: "Checkout is failing",
					service: { id: SERVICE, type: "service_reference" },
					urgency: "high",
					incident_key: KEY,
					body: { type: "incident_body", details: "promotion-1" },
					assignments: [{ assignee: { id: ADA, type: "user_reference" } }],
				},
			}),
		)
		.willRespondWith(201, (builder) =>
			builder.jsonBody({ incident: incident("triggered", "user_reference") }),
		)
		.executeTest(async ({ url }) => {
			expect(
				await createPagerDutyReceiver(deps(url)).page(request, ctx),
			).toEqual({ status: "accepted", pageRef: INCIDENT_ID });
		});
});

it("reassigns the incident when it escalates", async () => {
	pact
		.addInteraction()
		.given("a triggered incident")
		.uponReceiving("a request for the incident")
		.withRequest("GET", `/incidents/${INCIDENT_ID}`, (builder) =>
			builder.headers(reads),
		)
		.willRespondWith(200, (builder) =>
			builder.jsonBody({ incident: incident("triggered", "user_reference") }),
		);
	await pact
		.addInteraction()
		.given("a triggered incident")
		.uponReceiving("a reassignment to the next person")
		.withRequest("PUT", `/incidents/${INCIDENT_ID}`, (builder) =>
			builder.headers(writes).jsonBody({
				incident: {
					type: "incident_reference",
					assignments: [{ assignee: { id: GRACE, type: "user_reference" } }],
				},
			}),
		)
		.willRespondWith(200, (builder) =>
			builder.jsonBody({ incident: incident("triggered", "user_reference") }),
		)
		.executeTest(async ({ url }) => {
			expect(
				await createPagerDutyReceiver(deps(url)).page(
					{ ...request, step: 2, responderId: GRACE, pageRef: INCIDENT_ID },
					ctx,
				),
			).toEqual({ status: "accepted", pageRef: INCIDENT_ID });
		});
});

it("tells a notification from a human acknowledgement", async () => {
	await pact
		.addInteraction()
		.given("an incident a person was notified of and acknowledged")
		.uponReceiving("a request for the incident log")
		.withRequest("GET", `/incidents/${INCIDENT_ID}/log_entries`, (builder) =>
			builder.headers(reads).query({ limit: "100", offset: "0" }),
		)
		.willRespondWith(200, (builder) =>
			builder.jsonBody({
				...page,
				log_entries: [
					{
						id: string("RACK"),
						type: "acknowledge_log_entry",
						created_at: instant("2026-12-23T12:02:00Z"),
						agent: { id: string(ADA), type: "user_reference" },
					},
					{
						id: string("RNOTIFY"),
						type: "notify_log_entry",
						created_at: instant("2026-12-23T12:00:05Z"),
						agent: { id: string(SERVICE), type: "service_reference" },
						user: user(ADA),
					},
				],
			}),
		)
		.executeTest(async ({ url }) => {
			expect(
				await createPagerDutyReceiver(deps(url)).observe(
					{ pageRef: INCIDENT_ID },
					ctx,
				),
			).toEqual({
				deliveries: [
					{
						receiptId: "RNOTIFY",
						responderId: ADA,
						deliveredAtMs: NOW + 5_000,
					},
				],
				decision: {
					evidenceId: "RACK",
					responderId: ADA,
					decision: "acknowledged",
					answeredAtMs: NOW + 120_000,
				},
			});
		});
});

it("holds the fake PagerDuty of the other tests to the same contract", async () => {
	vi.stubEnv("HTTPS_PROXY", "");
	vi.stubEnv("HTTP_PROXY", "");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	let world = fakePagerDuty(() => NOW);
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		const method = TRANSPORT_METHODS.find((known) => known === request.method);
		if (method === undefined)
			throw new Error(`the verifier sent ${request.method}`);
		const answer = await world.http({
			url: `https://${PAGERDUTY_HOSTS.us}${request.url}`,
			method,
			headers: {},
			timeoutMs: 5_000,
			maxResponseBytes: 1_000_000,
			...(body ? { body } : undefined),
		});
		response.writeHead(answer.status, { "content-type": "application/json" });
		response.end(answer.body);
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const reset = async () => {
		world = fakePagerDuty(() => NOW);
	};
	const triggered = async () => {
		await reset();
		await createPagerDutyReceiver({
			config: CONFIG,
			credentials,
			http: world.http,
		}).page(request, ctx);
		for (const stored of world.incidents) stored.id = INCIDENT_ID;
	};
	try {
		await new Verifier({
			provider: "pagerduty-rest-v2",
			providerBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			pactUrls: [join(directory, "hobo-cd-pagerduty-pagerduty-rest-v2.json")],
			logLevel: "error",
			stateHandlers: {
				"an escalation policy with one person on call": reset,
				"no incident with the key": reset,
				"a triggered incident": triggered,
				"an incident a person was notified of and acknowledged": async () => {
					await triggered();
					world.answer(INCIDENT_ID, "acknowledged", {
						id: ADA,
						type: "user_reference",
					});
				},
			},
		}).verifyProvider();
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});
