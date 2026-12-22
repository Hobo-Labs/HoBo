import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	assertGeneratedMatches,
	writeGeneratedBindings,
} from "../src/wit-gen.js";

describe("wit round-trip", () => {
	it("regenerates byte-identical bindings for every world", async () => {
		const result = await assertGeneratedMatches();
		expect(result.checked).toBeGreaterThan(0);
	}, 180_000);
});

it("replaces stale declarations and distinguishes content drift from extra files", async () => {
	const generatedRoot = await mkdtemp(join(tmpdir(), "hobo-binding-test-"));
	try {
		const extra = join(generatedRoot, "extra.d.ts");
		await writeFile(extra, "stale");
		const files = await writeGeneratedBindings({ outDir: generatedRoot });
		expect(await assertGeneratedMatches({ generatedRoot })).toEqual({
			checked: files.length,
		});
		const first = files[0];
		if (!first) throw new Error("No generated declarations");
		await writeFile(join(generatedRoot, first), "changed");
		await expect(assertGeneratedMatches({ generatedRoot })).rejects.toThrow(
			`wit_toolchain.generated_content_drift: ${first}`,
		);
		await writeFile(extra, "extra");
		await expect(assertGeneratedMatches({ generatedRoot })).rejects.toThrow(
			"wit_toolchain.generated_file_drift",
		);
	} finally {
		await rm(generatedRoot, { recursive: true, force: true });
	}
}, 60_000);
