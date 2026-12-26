import { spawnSync } from "node:child_process";

export interface UnreadCliOption {
	readonly file: string;
	readonly line: number;
	readonly option: string;
}

const CLI_SHELL = "packages/internal/core/cli-shell/src";
const SHELL_OPTIONS = `${CLI_SHELL}/shell-options.ts`;
const SUBCOMMANDS = `${CLI_SHELL}/subcommands.ts`;
const CLI_SOURCES = [
	"apps/cli/src",
	"packages/internal/core/commands/src",
	CLI_SHELL,
];

const OPTION_TABLE = /\b(?:parseArgs\(|optionsFor:)/u;
const PARSE_ARGS_ENTRY =
	/(?<![\w"-])"?(?<option>[a-z][\w-]*)"?: \{\s*type: "(?:boolean|string)"/gu;
const SUBCOMMAND_ENTRY =
	/(?<![\w"-])"?(?!defaultSubcommand\b)(?<option>[a-z][\w-]*)"?: "(?:switch|value|secret)"/gu;
const SHELL_ENTRY = /\bkey: "(?<option>\w+)"/gu;
const PROPERTY_READ = /\.(?<name>[A-Za-z]\w*)/gu;
const QUOTED_READ = /(["'`])(?<name>[a-z][\w-]*)\1(?!\s*:)/gu;
const DESTRUCTURED = /\{(?<names>[^{}]*)\}\s*(?::[^=;]*)?=(?![=>])/gu;
const NAME = /[A-Za-z][\w-]*/gu;

function declarations(file: string, text: string): RegExp | undefined {
	if (file === SHELL_OPTIONS) return SHELL_ENTRY;
	if (file === SUBCOMMANDS) return SUBCOMMAND_ENTRY;
	return OPTION_TABLE.test(text) ? PARSE_ARGS_ENTRY : undefined;
}

function named(text: string, pattern: RegExp, group: string): string[] {
	return Array.from(
		text.matchAll(pattern),
		(match) => match.groups?.[group],
	).filter((name) => name !== undefined);
}

export function unreadCliOptions(
	sources: ReadonlyMap<string, string>,
): UnreadCliOption[] {
	const read = new Set<string>();
	for (const [file, text] of sources) {
		if (file === SHELL_OPTIONS || file === SUBCOMMANDS) continue;
		for (const name of named(text, PROPERTY_READ, "name")) read.add(name);
		for (const name of named(text, QUOTED_READ, "name")) read.add(name);
		for (const names of named(text, DESTRUCTURED, "names"))
			for (const [name] of names.matchAll(NAME)) read.add(name);
	}
	return Array.from(sources).flatMap(([file, text]) => {
		const pattern = declarations(file, text);
		if (pattern === undefined) return [];
		return Array.from(text.matchAll(pattern)).flatMap((match) => {
			const option = match.groups?.option;
			if (option === undefined || read.has(option)) return [];
			const line = text.slice(0, match.index).split("\n").length;
			return [{ file, line, option }];
		});
	});
}

export function trackedUnreadCliOptions(staged: boolean): UnreadCliOption[] {
	const listing = spawnSync(
		"git",
		[
			"grep",
			...(staged ? ["--cached"] : []),
			"-z",
			"-I",
			"-e^",
			"--",
			...CLI_SOURCES,
		],
		{ encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
	);
	const nothingMatched = listing.status === 1 && listing.stderr === "";
	if (listing.status !== 0 && !nothingMatched)
		throw new Error(`git grep failed: ${listing.stderr}`);
	const lines = new Map<string, string[]>();
	for (const row of listing.stdout.split("\n")) {
		const split = row.indexOf("\0");
		if (split < 0) continue;
		const file = row.slice(0, split);
		if (!file.endsWith(".ts") || file.includes("/_generated/")) continue;
		const known = lines.get(file) ?? [];
		known.push(row.slice(split + 1));
		lines.set(file, known);
	}
	return unreadCliOptions(
		new Map(Array.from(lines, ([file, text]) => [file, text.join("\n")])),
	);
}
