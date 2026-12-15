import { CANONICAL_VERBS } from "@hobo/commands";
import { describe, expect, it } from "vitest";
import { createComposedHoboCli } from "../src/cli.js";

const PENDING_VERBS: ReadonlySet<string> = new Set<string>(
	CANONICAL_VERBS.map(({ name }) => name).filter((name) => name === "yard"),
);

describe("composed CLI command inventory", () => {
	const cli = createComposedHoboCli();
	const wired = CANONICAL_VERBS.filter(({ name }) => !PENDING_VERBS.has(name));
	const pending = CANONICAL_VERBS.filter(({ name }) => PENDING_VERBS.has(name));

	it.each(wired)("wires $name and provides offline help", async ({ name }) => {
		const result = await cli.run([name, "--help"], { cwd: "/tmp" });
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("Usage:");
		expect(result.stdout).toContain("Status: implemented in this composition");
	});

	if (pending.length > 0)
		it.each(pending)(
			"lists pending $name with offline help that says it is not wired",
			async ({ name }) => {
				const result = await cli.run([name, "--help"], { cwd: "/tmp" });
				expect(result.exitCode).toBe(0);
				expect(result.stdout).toContain("Usage:");
				expect(result.stdout).toContain(
					"Status: not yet implemented in this composition",
				);
			},
		);

	it("wires fleet", () => {
		expect(pending.map(({ name }) => name)).not.toContain("fleet");
		expect(wired.map(({ name }) => name)).toContain("fleet");
	});

	it("keeps every pending verb canonical", () => {
		const names = new Set(CANONICAL_VERBS.map(({ name }) => name));
		for (const name of PENDING_VERBS) expect(names.has(name)).toBe(true);
	});
});
