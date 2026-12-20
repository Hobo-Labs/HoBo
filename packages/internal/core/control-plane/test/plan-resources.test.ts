import { DeploymentPlanError } from "@hobo/manifest-plan";
import { describe, expect, test } from "vitest";
import { resourcesByName } from "../src/plan-resources.js";

describe("resourcesByName", () => {
	test("indexes each resource by its name", () => {
		const db = { name: "db", port: "database" };
		const api = { name: "api", port: "http" };
		expect([...resourcesByName([db, api])]).toEqual([
			["db", db],
			["api", api],
		]);
	});

	test("refuses two resources with one name instead of keeping the last", () => {
		const read = () =>
			resourcesByName([
				{ name: "db", port: "database" },
				{ name: "db", port: "database" },
			]);
		expect(read).toThrow(DeploymentPlanError);
		expect(read).toThrow(/duplicate resource name "db"/u);
	});
});
