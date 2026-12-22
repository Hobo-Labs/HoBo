import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { undeclaredOptions } from "@hobo/cli-shell";
import { describe, expect, it } from "vitest";
import { SELF_PARSED_OPTIONS } from "./support/self-parsed-options.js";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

function sourcesAndGuides(): readonly string[] {
	return [
		...readdirSync(PACKAGE)
			.filter((name) => name.endsWith(".md"))
			.map((name) => join(PACKAGE, name)),
		...readdirSync(join(PACKAGE, "src"), {
			recursive: true,
			withFileTypes: true,
		})
			.filter(
				(entry) =>
					entry.isFile() &&
					entry.name.endsWith(".ts") &&
					!entry.parentPath.includes("_generated"),
			)
			.map((entry) => join(entry.parentPath, entry.name)),
	];
}

function numberedLines(): readonly (readonly [place: string, text: string])[] {
	return sourcesAndGuides().flatMap((path) =>
		readFileSync(path, "utf8")
			.split("\n")
			.map(
				(text, index) =>
					[`${relative(PACKAGE, path)}:${index + 1}`, text] as const,
			),
	);
}

describe("commands the CLI suggests", () => {
	it("names only options their parser accepts", () => {
		const lines = numberedLines();
		expect(lines.filter(([, text]) => /\bhobo \w/u.test(text))).not.toEqual([]);
		expect(
			lines.flatMap(([place, text]) =>
				undeclaredOptions(text, SELF_PARSED_OPTIONS).map(
					({ command, option }) => `${place} ${command} ${option}`,
				),
			),
		).toEqual([]);
	});

	it.each([
		["hobo ci usage --since 30d --bogus", "hobo ci usage", "--bogus"],
		["hobo ci fleet caches --plan --force", "hobo ci fleet caches", "--force"],
		["hobo cd plan --mode complete --force", "hobo cd plan", "--force"],
		["hobo cd freight list --reason x", "hobo cd freight list", "--reason"],
		["hobo cd releases show <id> --app x", "hobo cd releases show", "--app"],
		["hobo fleet token create --token x", "hobo fleet token create", "--token"],
		["hobo access request <env> --unlock", "hobo access request", "--unlock"],
	])("names the refused option in %j", (text, command, option) => {
		expect(undeclaredOptions(text, SELF_PARSED_OPTIONS)).toEqual([
			{ command, option },
		]);
	});
});
