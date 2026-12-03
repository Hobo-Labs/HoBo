import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const packages = join(root, "packages");

function files(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return files(path);
		return entry.isFile() &&
			/\.(?:[cm]?[jt]sx?|proto|cue|wit|json|sql|rs|py|go)$/u.test(entry.name)
			? [path]
			: [];
	});
}

it("keeps Alchemy references and dependencies outside core and financial policy packages", () => {
	const core = readdirSync(packages, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(packages, entry.name, "core"))
		.filter((directory) => existsSync(join(directory, "package.json")));
	const neutral = [
		...core,
		join(packages, "economics", "broker"),
		join(packages, "economics", "dispatcher"),
		join(packages, "economics", "pricing"),
	];
	expect(neutral).toContain(join(packages, "foundation", "core"));
	expect(neutral).toContain(join(packages, "runtime", "core"));
	expect(neutral).toContain(join(packages, "data", "core"));
	const references = neutral.flatMap((directory) => {
		const source = join(directory, "src");
		const inspected = [
			join(directory, "package.json"),
			...(existsSync(source) ? files(source) : []),
		];
		return inspected
			.filter((path) => /alchemy/iu.test(readFileSync(path, "utf8")))
			.map((path) => relative(root, path));
	});
	expect(references).toEqual([]);
});
