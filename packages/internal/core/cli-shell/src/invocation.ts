import type { TrustedVault } from "@hobo/core";
import type { CliContext, CommandResult } from "./envelope.js";
import type { CliFlags } from "./parse.js";
import type { SHELL_OPTIONS } from "./shell-options.js";
import type { VerbOptions } from "./subcommands.js";
import type { VerbName } from "./verbs.js";

export interface CommandRunInput {
	readonly context: CliContext;
	readonly flags: Readonly<CliFlags>;
	readonly args: readonly string[];
	readonly verb: string;
	readonly emitProgress: (message: string) => void;
}

type GlobalFlag = "json" | "camp" | "cwd" | "verbose" | "quiet" | "help";

type ShellOptions = typeof SHELL_OPTIONS;

type ShellFlag<V extends VerbName> = {
	[Token in keyof ShellOptions]: [V] extends [
		ShellOptions[Token]["verbs"][number],
	]
		? ShellOptions[Token]["key"]
		: never;
}[keyof ShellOptions];

declare const undeclared: unique symbol;

export interface DeclaredOnly {
	readonly [undeclared]?: never;
}

export type VerbFlags<V extends VerbName> = DeclaredOnly &
	Readonly<Pick<CliFlags, GlobalFlag | ShellFlag<V>>> & {
		readonly subcommandOptions?: DeclaredOnly & VerbOptions<V>;
	};

export interface VerbRunInput<V extends VerbName>
	extends Omit<CommandRunInput, "flags"> {
	readonly flags: VerbFlags<V>;
}

export interface PrepareInput {
	readonly action: "up";
	readonly projectDir: string;
	readonly cwd: string;
	readonly whatIf: boolean;
	readonly yes: boolean;
	readonly handOff?: boolean;
	readonly run: VerbRunInput<"up">;
}

export type PrepareOutcome =
	| {
			readonly kind: "ready";
			readonly steps: readonly PreparedStep[];
			readonly credentials?: TrustedVault;
	  }
	| { readonly kind: "refused"; readonly result: CommandResult };

export interface PreparedStep {
	readonly id: string;
	readonly outcome: "created" | "unchanged" | "would-create";
	readonly detail: string;
}
