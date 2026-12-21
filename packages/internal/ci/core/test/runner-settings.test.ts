import { describe, expect, it } from "vitest";
import { configuredRunnerLabels } from "../src/runner-settings.js";

describe("account runner configuration", () => {
	const integration = {
		provider: "blacksmith",
		organization: "Acme",
		enabled: true,
		runsOn: ["blacksmith-2vcpu-ubuntu-2204"],
	};

	it("keeps disconnected providers disabled despite a saved enabled integration", () => {
		const labels = configuredRunnerLabels(
			{ integrations: [integration], disconnected: ["blacksmith"] },
			"acme/widgets",
		);
		expect(labels.get("blacksmith")).toEqual([]);
	});

	it("limits enabled labels to the repository owner and excludes paused entries", () => {
		const settings = {
			integrations: [
				integration,
				{ ...integration, enabled: false, runsOn: ["paused"] },
			],
			disconnected: [],
		};
		expect(
			configuredRunnerLabels(settings, "acme/widgets").get("blacksmith"),
		).toEqual(integration.runsOn);
		expect(
			configuredRunnerLabels(settings, "other/widgets").get("blacksmith"),
		).toEqual([]);
	});
});
