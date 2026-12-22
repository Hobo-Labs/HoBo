import { RefusedOptionError, UsageError } from "./errors.js";
import { parseArgv } from "./parse.js";
import { resolveSubcommand, VERB_SUBCOMMANDS } from "./subcommands.js";
import { verbNames } from "./verbs.js";

export type AcceptsOption = (
	words: readonly string[],
	option: string,
) => boolean;

export interface UndeclaredOption {
	readonly command: string;
	readonly option: string;
}

const COMMAND =
	/(?<![\w@/.-])hobo[ \t]+(?<verb>[a-z][a-z-]*)(?<rest>[^\n]*?)(?=[`'"\n]|[,;:.)](?:\s|$)|&&|(?<![\w@/.-])hobo[ \t]|$)/gu;
const OPTION = /(?<![\w<>-])--?[a-z][a-z0-9-]*/giu;
const OPTION_SPAN = /(?<!\w)`(--?[a-z][a-z0-9-]*)/giu;
const WORDS = /^[a-z][a-z-]*(?:\|[a-z][a-z-]*)*$/u;

const SELF_PARSED_VERBS: ReadonlySet<string> = new Set(["ci", "cd", "fleet"]);

function selfParsed(verb: string, words: readonly string[]): boolean {
	if (!SELF_PARSED_VERBS.has(verb)) return false;
	const verbTable = VERB_SUBCOMMANDS.get(verb);
	return (
		verbTable === undefined || resolveSubcommand(verbTable, words) === undefined
	);
}

function refusesOption(argv: readonly string[]): boolean {
	try {
		parseArgv(argv);
		return false;
	} catch (error) {
		if (error instanceof UsageError) return error instanceof RefusedOptionError;
		throw error;
	}
}

function shellAccepts(argv: readonly string[], option: string): boolean {
	return (
		!refusesOption([...argv, option]) &&
		!refusesOption([...argv, option, "value"])
	);
}

function anySubcommandAccepts(verb: string, option: string): boolean {
	return [[], ...(VERB_SUBCOMMANDS.get(verb)?.subcommands.keys() ?? [])].some(
		(subcommand) =>
			shellAccepts(
				[verb, ...(Array.isArray(subcommand) ? [] : subcommand.split(" "))],
				option,
			),
	);
}

function topLevelAlternatives(usage: string): readonly string[] {
	const alternatives = [""];
	let depth = 0;
	for (const token of usage.split(/(\s+)/u)) {
		if (token === "|" && depth === 0) {
			alternatives.push("");
			continue;
		}
		depth += token.split(/[[(]/u).length - token.split(/[\])]/u).length;
		alternatives.push(`${alternatives.pop() ?? ""}${token}`);
	}
	return alternatives;
}

function leadingWords(alternative: string): readonly (readonly string[])[] {
	const choices: string[][] = [];
	for (const token of alternative.trim().split(/\s+/u)) {
		const bare = token.replace(/^\[|\]$/gu, "");
		if (!WORDS.test(bare) || choices.length === 2) break;
		choices.push(bare.split("|"));
	}
	const [first, second] = choices;
	if (first === undefined) return [[]];
	return first.flatMap((word) =>
		second === undefined ? [[word]] : second.map((next) => [word, next]),
	);
}

function optionsIn(text: string): readonly string[] {
	const [beforeOperands = ""] = text.split(/\s--(?=\s|$)/u);
	return beforeOperands.match(OPTION) ?? [];
}

export function undeclaredOptions(
	text: string,
	ownParsers: Readonly<Record<string, AcceptsOption>> = {},
): readonly UndeclaredOption[] {
	const joined = text
		.replace(/\n[ \t]+(?=\[)/gu, " ")
		.replaceAll(" [global flags]", "");
	const commands = [...joined.matchAll(COMMAND)].filter((match) =>
		verbNames.has(match.groups?.verb ?? ""),
	);
	const found: UndeclaredOption[] = [];
	for (const match of commands) {
		const verb = match.groups?.verb ?? "";
		const accepts: AcceptsOption =
			ownParsers[verb] ??
			((path, option) =>
				selfParsed(verb, path) || shellAccepts([verb, ...path], option));
		let words: readonly (readonly string[])[] = [[]];
		for (const alternative of topLevelAlternatives(match.groups?.rest ?? "")) {
			const named = leadingWords(alternative);
			const parent = words[0]?.[0];
			words =
				parent !== undefined &&
				words[0]?.length === 2 &&
				named.every((path) => path.length === 1)
					? named.map((path) => [parent, ...path])
					: named;
			for (const option of optionsIn(alternative))
				for (const path of words)
					if (!accepts(path, option))
						found.push({ command: ["hobo", verb, ...path].join(" "), option });
		}
	}
	const verbs = new Set(commands.map((match) => match.groups?.verb ?? ""));
	if (verbs.size === 0) return found;
	for (const [, option = ""] of joined.matchAll(OPTION_SPAN)) {
		const accepted = [...verbs].some((verb) => {
			const own = ownParsers[verb];
			if (own !== undefined) return own([], option);
			return SELF_PARSED_VERBS.has(verb) || anySubcommandAccepts(verb, option);
		});
		if (!accepted)
			found.push({ command: `hobo ${[...verbs].join("|")}`, option });
	}
	return found;
}
