import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
	checkPactInventory,
	parsePactDocument,
	verifyPact,
} from "../src/index.js";

const contracts = new URL("../contracts/", import.meta.url);

it("the inventory gate answers the recorded check of this package", async () => {
	const pact = parsePactDocument(
		JSON.parse(
			await readFile(
				new URL("pacts/harness-inventory-boundary.pact.json", contracts),
				"utf8",
			),
		),
	);
	const report = await verifyPact(pact, {
		name: "ContractHarnessPackage",
		async handle({ method, path }) {
			expect(`${method} ${path}`).toBe("GET /harness/inventory");
			return {
				status: 200,
				body: await checkPactInventory(fileURLToPath(contracts)),
			};
		},
	});
	expect(report.failures).toEqual([]);
});
