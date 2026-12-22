import { describe, expect, it } from "vitest";

import {
	loadYardDeploySources,
	yardDeployByTarget,
} from "./yard-deploy-source.js";

describe("Yard deploy sources", () => {
	it("keeps yard deploy surfaces as modules that export a Yard", async () => {
		const sources = await loadYardDeploySources();
		for (const entry of sources) {
			expect(entry.source, entry.targetId).not.toMatch(/\bwaspApp\b/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bcli\s*:/u);
			expect(entry.source, entry.targetId).not.toMatch(
				/examples\/try-site\/apps\//u,
			);
			expect(entry.source, entry.targetId).not.toMatch(/wasp-opensaas/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bstationBootstrap\b/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bcapabilities\s*:/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bresourceClass\s*:/u);
			expect(entry.source, entry.targetId).toContain("export default");
		}
	});

	it("loads every Pool target deploy surface from the repository", async () => {
		const sources = await loadYardDeploySources();
		const map = yardDeployByTarget(sources);
		expect(map.has("cloudflare")).toBe(true);
		expect(map.has("railway")).toBe(false);
		expect(map.has("vercel")).toBe(false);
		expect(map.get("cloudflare")?.source).toContain("@hobo/yard-cloudflare");
		expect(map.get("netlify")?.source).toContain("@hobo/cloud-netlify");
	});

	it("keeps one of two identical deploy sources and refuses two different ones for a Yard", () => {
		const source = {
			targetId: "campus",
			sourcePath: "yards/campus.deploy.ts",
			source: "export default campus;",
			moduleSpecifier: "@example/compute/production",
		};
		expect([...yardDeployByTarget([source, { ...source }])]).toEqual([
			["campus", source],
		]);
		expect(() =>
			yardDeployByTarget([
				source,
				{ ...source, source: "export default other;" },
			]),
		).toThrow("Two different deploy sources are registered for Yard campus");
	});
});
