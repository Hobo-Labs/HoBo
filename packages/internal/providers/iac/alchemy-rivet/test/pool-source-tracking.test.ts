import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { digestPoolSources, trackPoolSources } from "./support/pool-fixture.js";

const directories: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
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

it("accepts a claim whose checks hold over unchanged sources", () => {
	const { first, second } = sources();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(
		trackPoolSources([first, second]).verifyClaim({
			main: true,
			binding: true,
		}),
	).toBe(true);
	expect(error).not.toHaveBeenCalled();
});

it("refuses a claim and names each failed check", () => {
	const { first, second } = sources();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(
		trackPoolSources([first, second]).verifyClaim({
			main: true,
			registry: false,
			binding: false,
		}),
	).toBe(false);
	expect(error).toHaveBeenCalledExactlyOnceWith(
		"rivet-source-unverified: registry, binding",
	);
});

it("refuses a claim and names the sources that changed", () => {
	const { first, second } = sources();
	const tracked = trackPoolSources([first, second]);
	writeFileSync(first, "export const first = 4;\n");
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	expect(tracked.verifyClaim({ main: true })).toBe(false);
	expect(error).toHaveBeenCalledExactlyOnceWith(
		`rivet-source-unverified: sources ${JSON.stringify([first])}`,
	);
});

it("reports unchanged sources only while every digest still matches", () => {
	const { first, second } = sources();
	const tracked = trackPoolSources([first, second]);
	expect(tracked.unchanged()).toBe(true);
	writeFileSync(second, "export const second = 5;\n");
	expect(tracked.unchanged()).toBe(false);
});
