import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { digestPoolSources, trackPoolSources } from "./support/pool-fixture.js";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function sources() {
	const directory = mkdtempSync(join(tmpdir(), "hobo-pool-sources-"));
	directories.push(directory);
	const first = join(directory, "first.js");
	const second = join(directory, "second.js");
	writeFileSync(first, "export const first = 1;\n");
	writeFileSync(second, "export const second = 2;\n");
	return { first, second };
}

it("digests the tracked sources like digestPoolSources", () => {
	const { first, second } = sources();
	expect(trackPoolSources([first, second]).digest).toBe(
		digestPoolSources([first, second]),
	);
});

it("names no source while every tracked source is unchanged", () => {
	const { first, second } = sources();
	expect(trackPoolSources([first, second]).changed()).toEqual([]);
});

it("names each source whose bytes changed after tracking", () => {
	const { first, second } = sources();
	const tracked = trackPoolSources([first, second]);
	writeFileSync(second, "export const second = 3;\n");
	expect(tracked.changed()).toEqual([second]);
});

it("names a source that can no longer be read", () => {
	const { first, second } = sources();
	const tracked = trackPoolSources([first, second]);
	rmSync(first);
	expect(tracked.changed()).toEqual([first]);
});
