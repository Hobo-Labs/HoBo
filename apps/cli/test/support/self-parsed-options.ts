import type { AcceptsOption } from "@hobo/cli-shell";
import { parseArgv, RefusedOptionError } from "@hobo/cli-shell";
import {
	CD_SUBCOMMANDS,
	isLifecycleAction,
	LIFECYCLE_ACTIONS,
	parseLifecycleArgs,
} from "@hobo/commands";
import {
	acceptsCdReleaseOption,
	CD_RELEASE_COMMANDS,
} from "../../src/cd-release-command.js";
import { STAGED_OPTIONS } from "../../src/cd-staged-selection.js";
import { CI_OPTIONS } from "../../src/ci-command.js";
import { type CiOptionSpec, findCiCommand } from "../../src/ci-commands.js";
import { CI_FLEET_CACHES_OPTIONS } from "../../src/ci-fleet-caches.js";
import { FLEET_OPTIONS } from "../../src/fleet-command.js";
import { withoutRelayFlag } from "../../src/relay-args.js";

const FLEET_SPECS: ReadonlyMap<string, object> = new Map(
	Object.entries(FLEET_OPTIONS),
);

const MEMBER_CHANGES: ReadonlySet<string> = new Set([
	"approve",
	"accept",
	"reject",
	"suspend",
	"resume",
	"unlock",
	"revoke",
]);

const SHARED: ReadonlySet<string> = new Set([
	"--json",
	"--cwd",
	"--verbose",
	"-q",
	"--help",
	"-h",
	"--format",
	"-F",
]);

function shellAccepts(argv: readonly string[]): boolean {
	try {
		parseArgv(argv);
		return true;
	} catch (error) {
		return !(error instanceof RefusedOptionError);
	}
}

function lifecycleAccepts(option: string): boolean {
	return [[option], [option, "value"]].some((args) => {
		const parsed = parseLifecycleArgs(args);
		return parsed.ok || !parsed.message.startsWith("Unknown option");
	});
}

function ciSpec(words: readonly string[]): CiOptionSpec {
	const [name = "", ...rest] = words;
	if (name === "fleet")
		return rest[0] === "caches" ? CI_FLEET_CACHES_OPTIONS : {};
	return findCiCommand(name)?.optionsFor(rest) ?? CI_OPTIONS;
}

function relayAccepts(option: string): boolean {
	return withoutRelayFlag([option, "value"]).length === 0;
}

function longName(option: string): string {
	return option.replace(/^--/u, "");
}

const ci: AcceptsOption = (words, option) =>
	SHARED.has(option) ||
	relayAccepts(option) ||
	(isLifecycleAction(words[0] ?? "") && lifecycleAccepts(option)) ||
	Object.hasOwn(ciSpec(words), longName(option)) ||
	(!findCiCommand(words[0] ?? "") && ["-y", "-f"].includes(option));

const cd: AcceptsOption = (words, option) => {
	const [first] = words;
	if (SHARED.has(option) || relayAccepts(option)) return true;
	if (first === undefined)
		return [
			...CD_RELEASE_COMMANDS,
			...LIFECYCLE_ACTIONS,
			...CD_SUBCOMMANDS.subcommands.keys(),
		].some((command) => cd(command.split(" "), option));
	if (CD_RELEASE_COMMANDS.includes(first)) {
		if (acceptsCdReleaseOption(words, longName(option))) return true;
		if (!CD_SUBCOMMANDS.subcommands.has(first)) return false;
	}
	if (isLifecycleAction(first))
		return (
			lifecycleAccepts(option) || (first === "up" && STAGED_OPTIONS.has(option))
		);
	return (
		shellAccepts(["cd", ...words, option]) &&
		shellAccepts(["cd", ...words, option, "value"])
	);
};

const fleet: AcceptsOption = (words, option) => {
	const [first = "", second = ""] = words;
	const spec =
		FLEET_SPECS.get(first) ??
		FLEET_SPECS.get(`${first} ${second}`) ??
		(first === "member" && MEMBER_CHANGES.has(second)
			? FLEET_OPTIONS["member change"]
			: {});
	return ["-h", "--help"].includes(option)
		? true
		: Object.hasOwn(spec, longName(option));
};

export const SELF_PARSED_OPTIONS = { ci, cd, fleet };
