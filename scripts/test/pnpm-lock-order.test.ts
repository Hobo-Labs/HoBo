import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const LOCKFILE = new URL("../../pnpm-lock.yaml", import.meta.url);

type DependencyMap = Readonly<{
	owner: string;
	section: string;
	names: readonly string[];
}>;

function dependencyMaps(text: string): DependencyMap[] {
	const maps: DependencyMap[] = [];
	let owner = "";
	let section = "";
	let names: string[] = [];
	const close = () => {
		if (section && names.length > 0) maps.push({ owner, section, names });
		names = [];
	};
	for (const line of text.split("\n")) {
		const entry = /^ {2}(\S.*):$/u.exec(line);
		const heading = /^ {4}([a-zA-Z]*[dD]ependencies):$/u.exec(line);
		const name = /^ {6}(?! )'?([^']+?)'?:(?: |$)/u.exec(line);
		if (entry) {
			close();
			owner = entry[1] ?? "";
			section = "";
		} else if (heading) {
			close();
			section = heading[1] ?? "";
		} else if (section && name) {
			names.push(name[1] ?? "");
		} else if (!/^ {6,}/u.test(line)) {
			close();
			section = "";
		}
	}
	close();
	return maps;
}

function misordered(maps: readonly DependencyMap[]): string[] {
	return maps.flatMap(({ owner, section, names }) =>
		names.flatMap((name, index) => {
			const previous = names[index - 1];
			return previous !== undefined && previous > name
				? [`${owner} ${section}: ${previous} before ${name}`]
				: [];
		}),
	);
}

describe("pnpm-lock.yaml key order", () => {
	it("keeps every dependency map in the order pnpm writes it", () => {
		const maps = dependencyMaps(readFileSync(LOCKFILE, "utf8"));
		assert.ok(maps.length > 1000, `read only ${maps.length} dependency maps`);
		assert.deepEqual(
			misordered(maps),
			[],
			"pnpm writes node_modules/.pnpm/lock.yaml sorted, and hobo-mcp reinstalls whenever that file differs from pnpm-lock.yaml; move the entries or run pnpm install --lockfile-only",
		);
	});

	it("reports an entry appended after a later name", () => {
		const maps = dependencyMaps(
			[
				"importers:",
				"  packages/a:",
				"    devDependencies:",
				"      '@hobo/repo-root':",
				"        specifier: workspace:*",
				"      graphql:",
				"        specifier: 16.14.2",
				"      '@hobo/testing-core':",
				"        specifier: workspace:*",
				"",
			].join("\n"),
		);
		assert.deepEqual(misordered(maps), [
			"packages/a devDependencies: graphql before @hobo/testing-core",
		]);
	});
});
