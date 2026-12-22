import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildPrivateExecutable } from "../src/cue-executable.js";

it("keeps earlier CUE builds runnable when another writer reuses their cache slot", async () => {
	const root = await mkdtemp(join(tmpdir(), "cue-ts-race-"));
	const cached = join(root, "cue-ts");
	try {
		const first = await buildPrivateExecutable(cached, (out) =>
			writeFile(out, "first"),
		);
		const second = await buildPrivateExecutable(cached, async (out) => {
			expect(await readFile(out, "utf8")).toBe("first");
			await writeFile(out, "second");
		});
		expect(await readFile(first, "utf8")).toBe("first");
		expect(await readFile(second, "utf8")).toBe("second");
		expect(await readFile(cached, "utf8")).toBe("second");
		const files = await readdir(root);
		await expect(
			buildPrivateExecutable(cached, async (out) => {
				await writeFile(out, "partial");
				throw new Error("compiler failed");
			}),
		).rejects.toThrow("compiler failed");
		expect(await readdir(root)).toEqual(files);
		expect(await readFile(cached, "utf8")).toBe("second");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
