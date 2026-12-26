import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	type ChaosDeclaration,
	chaos,
	createCampChaosTarget,
	createFetchChaosTarget,
	createWaiverService,
	executeChaosExperiment,
	policyPack,
	rule,
	type WaiverDeclaration,
	waiver,
} from "../src/index.js";

type DeclarationContract = Readonly<{
	interactions: readonly Readonly<{
		description: string;
		request: Readonly<{ body: WaiverDeclaration | ChaosDeclaration }>;
		response: Readonly<{ status: number; body: object }>;
	}>[];
}>;

const TENANT = "acme";
const clock = createManualClock("2026-06-30T12:00:00.000Z");
const pact: DeclarationContract = JSON.parse(
	await readFile(
		new URL(
			"../contracts/pacts/sdk-declarations-boundary.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);

let dataDir: string;
let store: ReturnType<typeof createRuntimeLocalEventStore>;
beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "sdk-declarations-pact-"));
	store = createRuntimeLocalEventStore({ dataDir, clock });
});
afterEach(async () => {
	store.close();
	await rm(dataDir, { recursive: true, force: true });
});

const operator = () => ({
	store,
	tenant: TENANT,
	actor: { kind: "user" as const, id: "alice" },
	now: clock.now,
});

async function factsOf(kind: string, id: string) {
	const facts = [];
	for await (const { type, data } of store.read(
		`${kind}:${JSON.stringify([TENANT, id])}`,
	))
		facts.push({ type, data });
	return facts;
}

async function submitWaiver(recorded: WaiverDeclaration) {
	const declaration = waiver(recorded.decisionId, recorded);
	expect(declaration).toEqual(recorded);
	const { status } = await createWaiverService({
		...operator(),
		actorScopes: ["camp.failover"],
	}).request(
		declaration,
		{
			subject: { kind: "user", id: "alice", scopes: ["camp.failover"] },
			action: "camp.failover",
			resource: { kind: "camp", id: "prod-eu" },
			phase: "apply",
		},
		policyPack("eu-residency", {}, [
			rule("stay-in-eu", {
				phase: "apply",
				when: { action: "camp.failover" },
				effect: "deny",
			}),
		]),
	);
	return {
		status,
		facts: await factsOf("sdk-waiver", declaration.decisionId),
	};
}

async function runExperiment(recorded: ChaosDeclaration) {
	const declaration = chaos(recorded.name, recorded);
	expect(declaration).toEqual(recorded);
	const { target } = declaration.inject;
	const latency = new Request("http://checkout/latency");
	const { status, executionId } = await executeChaosExperiment(declaration, {
		...operator(),
		actorScopes: ["chaos.execute"],
		executionId: declaration.name,
		target: createCampChaosTarget(target, [
			createFetchChaosTarget("checkout", () => new Response("ok")),
		]),
		pack: policyPack("chaos-budget", {}, []),
		authorization: {
			subject: { kind: "user", id: "alice" },
			action: "chaos.execute",
			resource: { kind: "camp", id: target },
			phase: "apply",
		},
		checks: {
			"slo:checkout.latency": { request: latency, expectedStatus: 200 },
			"slo:photos.availability < 99.9%": {
				request: latency,
				expectedStatus: 503,
			},
		},
	});
	return { status, facts: await factsOf("sdk-chaos", executionId) };
}

it.each(pact.interactions)("$description", async ({ request, response }) => {
	const { body } = request;
	const outcome =
		"decisionId" in body ? await submitWaiver(body) : await runExperiment(body);
	expect({
		status: outcome.status === "requested" ? 202 : 200,
		body: outcome,
	}).toMatchObject(response);
});
