import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
	checkPactInventory,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";

const contracts = fileURLToPath(new URL("../contracts", import.meta.url));

describe("the repo-root pact", () => {
	it("is listed in the inventory", async () => {
		expect(await checkPactInventory(contracts)).toEqual({
			ok: true,
			problems: [],
		});
	});

	it("records an in-process library with no service boundary", async () => {
		const pact = parsePactDocument(
			JSON.parse(
				await readFile(
					`${contracts}/pacts/repo-root-boundary.pact.json`,
					"utf8",
				),
			),
		);
		expect(pact.provider.name).toBe("RepoRootPackage");
		expect(pact.interactions[0]?.response.body).toEqual({
			ownsServiceBoundary: false,
		});
	});
});
