import { readFileSync } from "node:fs";
import { parsePactDocument, verifyPact } from "@hobo/testing-contract-harness";
import { expect, it } from "vitest";
import {
	ComponentHostPlanningError,
	createReferenceComponentHostManifest,
	createReferenceRuntimeLocalHost,
	planComponentHost,
} from "../src/suites/component-host/index.js";

const pact = parsePactDocument(
	JSON.parse(
		readFileSync(
			new URL(
				"../contracts/pacts/conformance-component-host.pact.json",
				import.meta.url,
			),
			"utf8",
		),
	),
);

it("the planner answers every recorded component host", async () => {
	const report = await verifyPact(pact, {
		name: "ComponentHostAdapter",
		handle({ method, path, body }) {
			expect(`${method} ${path}`).toBe("POST /component-host/plan");
			const { hostKind, hostVersion } = body as {
				hostKind: string;
				hostVersion: string;
			};
			try {
				return {
					status: 200,
					body: planComponentHost(
						createReferenceComponentHostManifest(),
						createReferenceRuntimeLocalHost({
							kind: hostKind,
							version: hostVersion,
						}),
					),
				};
			} catch (cause) {
				if (!(cause instanceof ComponentHostPlanningError)) throw cause;
				return { status: 409, body: { ...cause } };
			}
		},
	});
	expect(report.failures).toEqual([]);
});
