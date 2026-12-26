import path from "node:path";

import { RefusedOptionError, UsageError } from "./errors.js";
import {
	parseSecretSource,
	refuseSecretOnCommandLine,
	type SecretSource,
	STANDARD_INPUT_SECRET_SOURCE,
} from "./secret-source.js";
import { shellOption } from "./shell-options.js";
import {
	acceptedOptions,
	resolveSubcommand,
	type SubcommandOptions,
	type SubcommandOptionValue,
	VERB_SUBCOMMANDS,
	type VerbSubcommandTable,
} from "./subcommands.js";
import { RETIRED_VERBS, verbNames } from "./verbs.js";

export interface CliFlags {
	readonly json: boolean;
	readonly camp: string | null;
	readonly cwd: string;
	readonly verbose: boolean;
	readonly quiet: boolean;
	readonly help: boolean;
	readonly to: string | null;
	readonly rollback: boolean;
	readonly target: string | null;
	readonly check: boolean;
	readonly offline: boolean;
	readonly assist?: boolean;
	readonly fix?: boolean;
	readonly template: string | null;
	readonly force: boolean;
	readonly hold: boolean;
	readonly runtime: string | null;
	readonly config: string | null;
	readonly policies: string | null;
	readonly request: string | null;
	readonly init: boolean;
	readonly once: boolean;
	readonly serve: boolean;
	readonly devenv?: boolean;
	readonly devenvProfile?: string | null;
	readonly port: string | null;
	readonly home: string | null;
	readonly host: string | null;
	readonly broker: string | null;
	readonly brokerUri: string | null;
	readonly anonymous: boolean;
	readonly temporary: boolean;
	readonly tokenFile?: SecretSource | null;
	readonly region: string | null;
	readonly budgetId?: string | null;
	readonly whatIf?: boolean;
	readonly mode?: string | null;
	readonly recovery?: readonly string[] | null;
	readonly delete?: boolean;
	readonly rotateAccess?: boolean;
	readonly relay?: string | null;
	readonly logout?: boolean;
	readonly subcommandOptions?: SubcommandOptions;
}

type MutableParserFlags = {
	-readonly [Key in keyof Omit<CliFlags, "subcommandOptions">]-?: CliFlags[Key];
};

export interface CliRequest {
	readonly verb: string | null;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly help: boolean;
	readonly flags: CliFlags & { readonly subcommandOptions: SubcommandOptions };
}

export interface ParseArgvOptions {
	readonly cwd?: string;
}

const VALUE_GLOBAL_FLAGS: ReadonlySet<string> = new Set(["--cwd", "--camp"]);

function firstWord(
	tokens: readonly string[],
	verbTable: VerbSubcommandTable | undefined,
): string | undefined {
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		if (token === "--") return undefined;
		if (!token.startsWith("-")) return token;
		const kind = verbTable?.options.get(token.slice(2));
		if (
			VALUE_GLOBAL_FLAGS.has(token) ||
			(token.startsWith("--") && kind !== undefined && kind !== "switch")
		)
			index += 1;
	}
	return undefined;
}

function passesArgumentsThrough(
	verb: string,
	rest: readonly string[],
): boolean {
	if (verb === "ci") return true;
	if (verb !== "cd") return false;
	const table = VERB_SUBCOMMANDS.get(verb);
	const group = firstWord(rest, table);
	return (
		group !== undefined &&
		![...(table?.subcommands.keys() ?? [])].some(
			(name) => name.split(" ")[0] === group,
		)
	);
}

export function parseArgv(
	argv: readonly string[],
	options: ParseArgvOptions = {},
): CliRequest {
	const flags: MutableParserFlags = {
		json: false,
		camp: null,
		cwd: path.resolve(options.cwd ?? process.cwd()),
		verbose: false,
		quiet: false,
		help: false,
		to: null,
		rollback: false,
		target: null,
		check: false,
		offline: false,
		assist: false,
		fix: false,
		template: null,
		force: false,
		hold: false,
		runtime: null,
		config: null,
		policies: null,
		request: null,
		init: false,
		once: false,
		serve: false,
		devenv: false,
		devenvProfile: null,
		port: null,
		home: null,
		host: null,
		broker: null,
		brokerUri: null,
		anonymous: false,
		temporary: false,
		tokenFile: null,
		region: null,
		budgetId: null,
		whatIf: false,
		mode: null,
		recovery: null,
		delete: false,
		rotateAccess: false,
		relay: null,
		logout: false,
	};
	const args: string[] = [];
	const subcommandOptions = new Map<string, SubcommandOptionValue>();
	let verb: string | null = null;
	let raw = false;

	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === undefined) {
			continue;
		}

		if (token === "--") {
			if (raw) args.push("--");
			args.push(...argv.slice(index + 1));
			break;
		}

		if (token.startsWith("-")) {
			if (raw && token.startsWith("--cwd=")) {
				const value = token.slice("--cwd=".length);
				if (!value) throw new UsageError("--cwd requires a directory.");
				flags.cwd = path.resolve(value);
				continue;
			}
			if (
				raw &&
				(token === "--format" ||
					token === "-F" ||
					token.startsWith("--format="))
			) {
				const format = token.startsWith("--format=")
					? token.slice("--format=".length)
					: takeValue(argv, index, token);
				if (!token.startsWith("--format=")) index += 1;
				if (format === "json") flags.json = true;
				else
					throw new UsageError(
						`${verb === "cd" ? "CD" : "CI"} output format must be "json".`,
					);
				continue;
			}

			if (
				raw &&
				!["--json", "--cwd", "--verbose", "-q", "--help", "-h"].includes(token)
			) {
				args.push(token);
				continue;
			}
			const verbTable =
				raw || verb === null ? undefined : VERB_SUBCOMMANDS.get(verb);
			if (verbTable) {
				const taken = takeSubcommandOption(
					argv,
					index,
					verbTable,
					subcommandOptions,
				);
				if (taken !== undefined) {
					index = taken;
					continue;
				}
				if (verbTable.strict && !STRICT_GLOBAL_FLAGS.has(optionName(token)))
					throw unknownOption(token, verb);
			}
			index = parseOption(argv, index, flags, verb);
			continue;
		}

		if (!verb) {
			verb = token;
			raw = passesArgumentsThrough(verb, argv.slice(index + 1));
			continue;
		}

		args.push(token);
	}

	if (
		verb === "login" &&
		args.some(
			(v) => v === "logout" || v === "--logout" || v.startsWith("--logout="),
		)
	)
		throw new UsageError("Use hobo login --logout to clear the local session.");
	if (
		flags.logout &&
		(args.length ||
			(flags.home !== null && !flags.home.trim()) ||
			argv.filter((v) => v === "--home").length > 1 ||
			argv.filter((v) => v === "--cwd").length > 1 ||
			flags.relay !== null ||
			flags.broker !== null ||
			flags.brokerUri !== null)
	)
		throw new UsageError(
			"Use hobo login --logout with only global flags and an optional --home.",
		);
	if (flags.offline && (flags.assist || flags.fix)) {
		throw new UsageError(
			"hobo doctor --offline cannot be combined with --assist or --fix.",
		);
	}
	if (flags.to && flags.rollback) {
		throw new UsageError(
			'--to cannot be combined with --rollback. Use one revision selector for "hobo up".',
			["Pass either `--to <revision>` or `--rollback`, not both."],
		);
	}
	if (verb === "up" && flags.rollback && flags.mode) {
		throw new UsageError(
			"--mode cannot be combined with --rollback; rollback restores the previous Set exactly.",
		);
	}
	if (verb === "up" && flags.rotateAccess && (flags.to || flags.rollback)) {
		throw new UsageError(
			"--rotate-access cannot be combined with --to or --rollback. Select the revision first, then replace the credential.",
		);
	}
	if (verb === "up" && flags.whatIf && (flags.to || flags.rollback)) {
		throw new UsageError(
			"--what-if cannot preview a selected revision or rollback yet.",
		);
	}

	const verbTable =
		raw || verb === null ? undefined : VERB_SUBCOMMANDS.get(verb);
	if (verbTable) refuseUndeclared(verbTable, verb, args, subcommandOptions);

	return {
		verb,
		args,
		cwd: flags.cwd,
		help: flags.help,
		flags: {
			...flags,
			json:
				flags.json ||
				(verb === "cd" && subcommandOptions.get("format") === "json"),
			subcommandOptions: Object.freeze(Object.fromEntries(subcommandOptions)),
		},
	};
}

const STRICT_GLOBAL_FLAGS: ReadonlySet<string> = new Set([
	"--json",
	"--cwd",
	"--verbose",
	"-q",
	"--help",
	"-h",
]);

function takeSubcommandOption(
	argv: readonly string[],
	index: number,
	verbTable: VerbSubcommandTable,
	into: Map<string, SubcommandOptionValue>,
): number | undefined {
	const token = argv[index];
	if (token === undefined || !token.startsWith("--")) return undefined;
	const equals = token.indexOf("=");
	const name = token.slice(2, equals === -1 ? undefined : equals);
	const kind = verbTable.options.get(name);
	if (kind === undefined) {
		if (verbTable.options.get(`${name}-file`) === "secret")
			throw refuseSecretOnCommandLine(`--${name}`, `--${name}-file`);
		return undefined;
	}
	if (kind === "switch") {
		if (equals !== -1)
			throw new UsageError(`Option "--${name}" takes no value.`, [
				`Pass --${name} on its own.`,
			]);
		into.set(name, true);
		return index;
	}
	if (kind === "secret") {
		const raw =
			equals === -1
				? argv[index + 1] === STANDARD_INPUT_SECRET_SOURCE
					? STANDARD_INPUT_SECRET_SOURCE
					: takeValue(argv, index, token)
				: token.slice(equals + 1);
		into.set(name, parseSecretSource(`--${name}`, raw));
		return equals === -1 ? index + 1 : index;
	}
	if (equals === -1) {
		into.set(name, takeValue(argv, index, token));
		return index + 1;
	}
	const inline = token.slice(equals + 1);
	if (inline === "")
		throw new UsageError(`Option "--${name}" requires a value.`, [
			`Provide a value immediately after --${name}.`,
		]);
	into.set(name, inline);
	return index;
}

function refuseUndeclared(
	verbTable: VerbSubcommandTable,
	verb: string | null,
	args: readonly string[],
	options: ReadonlyMap<string, SubcommandOptionValue>,
): void {
	const subcommand = resolveSubcommand(verbTable, args);

	if (subcommand === undefined && verbTable.operand === undefined) return;
	const accepted =
		subcommand === undefined
			? new Set(verbTable.operand)
			: acceptedOptions(verbTable, subcommand);
	for (const name of options.keys())
		if (!accepted.has(name)) throw unknownOption(`--${name}`, verb, subcommand);
}

function parseOption(
	argv: readonly string[],
	index: number,
	flags: MutableParserFlags,
	verb: string | null,
): number {
	const argument = argv[index];
	if (argument === undefined) {
		return index;
	}

	if (argument.startsWith("--logout="))
		throw new UsageError("--logout takes no value.");
	const name = optionName(argument);
	if (name !== argument)
		return parseInlineOption(argv, index, flags, verb, name);
	switch (argument) {
		case "--json":
			flags.json = true;
			return index;
		case "--camp":
			flags.camp = takeValue(argv, index, argument);
			return index + 1;
		case "--cwd":
			flags.cwd = path.resolve(takeValue(argv, index, argument));
			return index + 1;
		case "--verbose":
			flags.verbose = true;
			return index;
		case "-q":
			flags.quiet = true;
			return index;
		case "--help":
		case "-h":
			flags.help = true;
			return index;
		case "--token":
			if (verb === "claim")
				throw refuseSecretOnCommandLine("--token", "--token-file");
			throw unknownOption(argument, verb);
		default:
			return parseVerbScopedOption(argv, index, flags, verb, argument);
	}
}

function parseVerbScopedOption(
	argv: readonly string[],
	index: number,
	flags: MutableParserFlags,
	verb: string | null,
	token: string,
): number {
	const option = shellOption(token, verb);
	if (option === undefined) throw unknownOption(token, verb);
	if (option.kind === "secret") {
		const raw =
			argv[index + 1] === STANDARD_INPUT_SECRET_SOURCE
				? STANDARD_INPUT_SECRET_SOURCE
				: takeValue(argv, index, token);
		flags[option.key] = parseSecretSource(token, raw);
		return index + 1;
	}
	if (option.kind === "value") {
		const value = takeValue(argv, index, token);
		option.validate?.(value);
		flags[option.key] = value;
		return index + 1;
	}
	if (option.kind === "list") {
		flags[option.key] = [
			...(flags[option.key] ?? []),
			takeValue(argv, index, token),
		];
		return index + 1;
	}
	if (option.once && flags[option.key])
		throw new UsageError(`Pass ${token} only once.`);
	flags[option.key] = option.set ?? true;
	return index;
}

function optionName(token: string): string {
	const equals = token.startsWith("--") ? token.indexOf("=") : -1;
	return equals === -1 ? token : token.slice(0, equals);
}

function parseInlineOption(
	argv: readonly string[],
	index: number,
	flags: MutableParserFlags,
	verb: string | null,
	name: string,
): number {
	const value = (argv[index] ?? "").slice(name.length + 1);
	if (value === "")
		throw new UsageError(`Option "${name}" requires a value.`, [
			`Provide a value immediately after ${name}=.`,
		]);
	const expanded = [
		...argv.slice(0, index),
		name,
		value,
		...argv.slice(index + 1),
	];
	if (parseOption(expanded, index, flags, verb) === index)
		throw new UsageError(`Option "${name}" takes no value.`, [
			`Pass ${name} on its own.`,
		]);
	return index;
}

function takeValue(
	argv: readonly string[],
	index: number,
	flag: string,
): string {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new UsageError(`Option "${flag}" requires a value.`, [
			`Provide a value immediately after ${flag}.`,
		]);
	}
	return value;
}

function unknownOption(
	token: string,
	verb: string | null,
	subcommand?: string,
): RefusedOptionError {
	const helpTarget = verb ? `hobo ${verb} --help` : "hobo --help";
	const scope = verb && subcommand ? ` for "hobo ${verb} ${subcommand}"` : "";
	return new RefusedOptionError(
		`Unknown option "${token}"${scope}. Run "${helpTarget}".`,
		[`Run \`${helpTarget}\` to see supported flags.`],
	);
}

export function unknownVerbMessage(input: string): string {
	const replacement = RETIRED_VERBS.get(input);
	if (replacement !== undefined)
		return `"hobo ${input}" was removed. ${replacement}`;
	const suggestion = nearestVerb(input);
	return `Unknown verb "${input}".${suggestion ? ` Did you mean "${suggestion}"?` : ""} Run "hobo --help".`;
}

export function assertKnownVerb(verb: string): void {
	if (!verbNames.has(verb)) {
		throw new UsageError(unknownVerbMessage(verb));
	}
}

function nearestVerb(input: string): string | null {
	let best: { candidate: string; distance: number } | null = null;
	for (const candidate of verbNames) {
		const distance = levenshtein(input, candidate);
		if (!best || distance < best.distance) {
			best = { candidate, distance };
		}
	}

	return best && best.distance <= (input.length <= 4 ? 1 : 2)
		? best.candidate
		: null;
}

function levenshtein(left: string, right: string): number {
	const distances = Array.from({ length: left.length + 1 }, () =>
		Array<number>(right.length + 1).fill(0),
	);
	for (let row = 0; row <= left.length; row += 1) {
		const rowValues = distances[row];
		if (rowValues) {
			rowValues[0] = row;
		}
	}
	for (let column = 0; column <= right.length; column += 1) {
		const firstRow = distances[0];
		if (firstRow) {
			firstRow[column] = column;
		}
	}

	for (let row = 1; row <= left.length; row += 1) {
		for (let column = 1; column <= right.length; column += 1) {
			const currentRow = distances[row];
			const previousRow = distances[row - 1];
			if (!currentRow || !previousRow) {
				continue;
			}
			const substitutionCost = left[row - 1] === right[column - 1] ? 0 : 1;
			currentRow[column] = Math.min(
				(currentRow[column - 1] ?? 0) + 1,
				(previousRow[column] ?? 0) + 1,
				(previousRow[column - 1] ?? 0) + substitutionCost,
			);
		}
	}

	return distances[left.length]?.[right.length] ?? Number.POSITIVE_INFINITY;
}
