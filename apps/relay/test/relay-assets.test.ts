import { readFile } from "node:fs/promises";
import { repoPath } from "@hobo/repo-root";
import { expect, it } from "vitest";
import { bootstrap, workflow } from "../src/_generated-assets/relay-assets.js";

it("bundles the exact reviewed GitHub Actions host files", async () => {
	expect(workflow).toBe(
		await readFile(
			repoPath(
				import.meta.url,
				"packages/internal/providers/ci/gh-actions/templates/hobo-ci-host.yml",
			),
			"utf8",
		),
	);
	expect(bootstrap).toBe(
		await readFile(
			repoPath(
				import.meta.url,
				"packages/internal/providers/ci/gh-actions/src/bootstrap.ts",
			),
			"utf8",
		),
	);
});
