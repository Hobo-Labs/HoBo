import { readFileSync } from "node:fs";
import { parseManifest } from "@hobo/bindles";
import type { PrincipalRef } from "@hobo/core";
import { asJsonObject, type JsonObject } from "@hobo/core/json";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { expect, it } from "vitest";
import {
	deploy,
	type HostingPlanningInput,
	type SharedHostingBudgetAuthority,
} from "../src/index.js";
import { registry } from "./support/memory-gateway.js";
import { memoryStore } from "./support/memory-store.js";

type Reservation = Awaited<ReturnType<SharedHostingBudgetAuthority["reserve"]>>;
type BudgetContract = Readonly<{
	interactions: readonly [
		Readonly<{
			description: string;
			request: Readonly<{
				operation: "resolve";
				budgetId: string;
				tenantId: string;
				objective: string;
				bindle: Readonly<{ value: JsonObject }>;
			}>;
			response: HostingPlanningInput;
		}>,
		...Readonly<{
			description: string;
			request: Readonly<{ operation: "reserve"; reservationId: string }>;
			response: Reservation;
		}>[],
	];
}>;

const ALICE: PrincipalRef = { kind: "user", id: "user:alice" };
const pact: BudgetContract = JSON.parse(
	readFileSync(
		new URL("../contracts/hosting-budget-planning.pact.json", import.meta.url),
		"utf8",
	),
);
const [planning, ...reservations] = pact.interactions;

async function admit(reservationId: string, reservation: Reservation) {
	const { bindle, budgetId, tenantId, objective } = planning.request;
	const calls: JsonObject[] = [];
	const unreached = async () => {
		throw new Error("admission only resolves and reserves");
	};
	const hostingBudgetAuthority: SharedHostingBudgetAuthority = {
		persistence: "durable-cas",
		resolve: async (request) => {
			calls.push(asJsonObject({ operation: "resolve", ...request }));
			return planning.response;
		},
		reserve: async (request) => {
			calls.push(asJsonObject({ operation: "reserve", ...request }));
			return reservation;
		},
		lookup: unreached,
		claimExecution: unreached,
		uncertain: unreached,
		settle: unreached,
	};
	const { store, log } = memoryStore();
	const result = await deploy(
		{
			store,
			actorHost: createInMemoryActorHost(),
			registry,
			hostingBudgetAuthority,
		},
		{
			deploymentId: reservationId.slice(`hosting:${tenantId}:`.length),
			bindle: parseManifest(bindle.value),
			config: { budgetId, objective },
		},
		{ tenant: tenantId, actor: ALICE },
	);
	return { calls, result, facts: log.map(({ type }) => type) };
}

it.each(reservations)("$description", async ({ request, response }) => {
	const { calls, result, facts } = await admit(request.reservationId, response);
	expect(calls).toMatchObject([planning.request, request]);
	if (response.ok) {
		expect(result).toMatchObject({
			status: "planned",
			hostingReservationId: response.reservationId,
		});
		expect(facts).toContain("hosting.BudgetReserved");
		expect(facts).toContain("deployment.Planned");
	} else {
		expect(result).toMatchObject({
			status: "rejected",
			reason: response.reason,
			remediations: [{ code: "budget.reservation-denied" }],
		});
		expect(facts).toEqual(["deployment.Requested", "deployment.PlanRejected"]);
	}
});
