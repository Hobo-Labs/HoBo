import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import {
	ConfigurationSchema,
	parseCiPolicy,
	parseConfiguration,
} from "@hobo/ci-core";
import { repoPath } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";
import { githubCiProviders } from "../src/provider-contracts.js";

const ciCoreDataModels = pathToFileURL(
	`${repoPath(import.meta.url, "packages/internal/ci/core/data-models")}/`,
);

async function configuration() {
	return fromJsonString(
		ConfigurationSchema,
		await readFile(
			new URL("fixtures/valid/configuration-ado.json", ciCoreDataModels),
			"utf8",
		),
	);
}
describe("Azure DevOps CI policy boundary", () => {
	it("accepts ADO only with its matching native execution backend", async () => {
		const config = await configuration();
		expect(
			parseConfiguration(
				toJsonString(ConfigurationSchema, config),
				githubCiProviders,
			).accounts[0]?.offers[0]?.backend,
		).toBe("ado");
	});
	it.each([
		["azure-devops", "gh-actions"],
		["github", "ado"],
	])("rejects mismatched %s/%s", async (provider, backend) => {
		const config = await configuration();
		const offer = config.accounts[0]?.offers[0];
		if (!offer) throw new Error("fixture missing offer");
		offer.provider = provider;
		offer.backend = backend;
		expect(() =>
			parseConfiguration(
				toJsonString(ConfigurationSchema, config),
				githubCiProviders,
			),
		).toThrow(/matching execution backend/);
	});
	it("accepts Station-owned ADO connections in desired policy", async () => {
		const policy = parseCiPolicy(
			await readFile(
				new URL("fixtures/valid/desired-policy-ado.json", ciCoreDataModels),
				"utf8",
			),
			githubCiProviders,
		);
		expect(policy.providers[0]).toMatchObject({
			kind: "azure-devops",
			connectionRef: "ado-pool",
			runsOn: "hobo-local",
		});
	});
});
