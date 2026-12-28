import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	DEVELOPMENT_CEREMONY_TEST_FILES,
	RELEASE_CANDIDATE_TEST_FILES,
	RELEASE_INTEGRATION_TEST_FILES,
} from "./support/release-integration-test-files.js";

type Project = {
	test?: {
		name?: string;
		include?: string[];
		exclude?: string[];
		isolate?: boolean;
		globalSetup?: unknown[];
	};
};
type VitestConfig = {
	test?: {
		exclude?: string[];
		maxWorkers?: number;
		maxConcurrency?: number;
		projects?: Project[];
		globalSetup?: unknown[];
		setupFiles?: unknown[];
	};
};

async function loadConfig(path: string): Promise<VitestConfig> {
	const loaded: { default: VitestConfig } = await import(
		new URL(path, import.meta.url).href
	);
	return loaded.default;
}

function projectsOf(config: VitestConfig, name: string) {
	const project = config.test?.projects?.find(
		(entry) => entry.test?.name === name,
	);
	expect(project, `${name} project missing`).toBeDefined();
	return project?.test ?? {};
}

describe("the slow integration lane split", () => {
	it("limits concurrent process rehearsals to the worker budget", async () => {
		const lane = await loadConfig("../vitest.release-integration.config.ts");
		expect(lane.test?.maxConcurrency).toBe(
			Math.min(5, lane.test?.maxWorkers ?? 5),
		);
	});

	it("names suites that exist", () => {
		expect(RELEASE_INTEGRATION_TEST_FILES.length).toBeGreaterThan(0);
		for (const file of RELEASE_INTEGRATION_TEST_FILES)
			expect(
				existsSync(join(import.meta.dirname, "..", file)),
				`${file} does not exist`,
			).toBe(true);
	});

	it("leaves the moved suites out of the default run", async () => {
		const config = await loadConfig("../vitest.config.ts");
		expect(config.test?.exclude).toEqual(
			expect.arrayContaining([...RELEASE_INTEGRATION_TEST_FILES]),
		);
	});

	it("keeps the release and development projects isolated and disjoint", async () => {
		const config = await loadConfig("../vitest.release-integration.config.ts");
		expect(config.test?.projects?.length).toBe(2);
		const release = projectsOf(config, "release-candidate");
		const development = projectsOf(config, "development-ceremony");
		expect(release.include).toEqual([...RELEASE_CANDIDATE_TEST_FILES]);
		expect(development.include).toEqual([...DEVELOPMENT_CEREMONY_TEST_FILES]);
		expect(release.isolate).toBe(true);
		expect(development.isolate).toBe(true);
		expect(new Set(RELEASE_INTEGRATION_TEST_FILES).size).toBe(
			RELEASE_INTEGRATION_TEST_FILES.length,
		);
	});

	it("keeps isolated homes and SQLite without downloading Wasmtime for the offline candidate", async () => {
		const [lane, root] = await Promise.all([
			loadConfig("../vitest.release-integration.config.ts"),
			loadConfig("../../../vitest.config.ts"),
		]);
		expect(lane.test?.globalSetup).toEqual(root.test?.globalSetup?.slice(0, 1));
		expect(lane.test?.globalSetup?.[0]).toMatch(/hobo-test-homes\.ts$/u);
		expect(projectsOf(lane, "development-ceremony").globalSetup).toEqual(
			root.test?.globalSetup?.slice(1),
		);
		expect(lane.test?.setupFiles).toEqual(root.test?.setupFiles);
	});
});
