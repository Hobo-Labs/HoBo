import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateCanDeploy } from "../../src/can-deploy.js";
import {
	type BoundaryContract,
	createBoundaryContract,
	parseBoundaryContract,
} from "../../src/contract-ir.js";

const { interactions } = JSON.parse(
	readFileSync(
		new URL(
			"../pacts/contract-engine-deployed-state.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);
const [{ request, response }] = interactions;
const { target } = request.query;
const running: BoundaryContract[] = response.body.contracts;

function promote(version: string, providedFields: string[]) {
	return evaluateCanDeploy({
		target,
		deployedState: response.body,
		candidate: {
			plan: { resources: [] },
			contracts: [
				createBoundaryContract({
					...running[0],
					version,
					mode: "promoted",
					requiredLayout: {
						format: "json-schema",
						requiredFields: ["id", "tenantId"],
						providedFields,
					},
				}),
			],
		},
	});
}

const row = {
	channel: "orders.http",
	contractId: "contract-orders-http",
	deployedVersion: "1.2.0",
};

describe("Contract Engine -> Deployed State Projection consumer contract", () => {
	it("reads the recorded running contracts as observed contracts", () => {
		expect(running.map(parseBoundaryContract)).toEqual(running);
		expect(running.map(({ mode }) => mode)).toEqual(["observed"]);
	});

	it("promotes a contract that keeps every field the observed one provides", () => {
		const verdict = promote("1.3.0", ["id", "tenantId", "total", "currency"]);
		expect(verdict).toMatchObject({ ok: true, target: "prod", reasons: [] });
		expect(verdict.matrix).toEqual([
			{ ...row, candidateVersion: "1.3.0", compatible: true },
		]);
	});

	it("refuses to promote a contract that drops an observed field", () => {
		const verdict = promote("2.0.0", ["id", "tenantId"]);
		expect(verdict.ok).toBe(false);
		expect(verdict.matrix).toEqual([
			{ ...row, candidateVersion: "2.0.0", compatible: false },
		]);
		expect(verdict.reasons).toMatchObject([
			{ code: "required-field-removed", fields: ["total"] },
		]);
	});

	it("refuses to promote a contract older than the observed major version", () => {
		const verdict = promote("0.9.0", ["id", "tenantId", "total"]);
		expect(verdict.ok).toBe(false);
		expect(verdict.reasons).toMatchObject([
			{ code: "version-regressed", prevVersion: "1.2.0", nextVersion: "0.9.0" },
		]);
	});
});
