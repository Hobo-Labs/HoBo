import type {
	CommandResult,
	CommandRunInput,
	VerbName,
	VerbRunInput,
} from "@hobo/cli-shell";
import { CANONICAL_VERBS, UsageError, verbNames } from "@hobo/cli-shell";
import { stubResult } from "../cloud/stub.js";

export type { CommandRunInput, VerbRunInput } from "@hobo/cli-shell";

export interface CommandModule<V extends VerbName = VerbName> {
	readonly help?: string;
	readonly run: (input: VerbRunInput<V>) => Promise<CommandResult>;

	readonly implemented?: boolean;
}

export interface RegisteredCommand {
	readonly help?: string;
	readonly run: (input: CommandRunInput) => Promise<CommandResult>;
	readonly implemented?: boolean;
}

export type VerbCommands = {
	readonly [V in VerbName]?: CommandModule<V>;
};

export interface CommandRegistry {
	readonly get: (verb: string) => RegisteredCommand;
	readonly listVerbs: () => readonly string[];
	readonly isImplemented: (verb: string) => boolean;
}

export function createCommandRegistry(
	overrides: VerbCommands = {},
): CommandRegistry {
	const registry = new Map<string, RegisteredCommand>();
	for (const verb of CANONICAL_VERBS) {
		registry.set(verb.name, stubCommand(verb.name));
	}

	for (const [name, command] of Object.entries(overrides)) {
		if (!verbNames.has(name)) {
			throw new UsageError(`Cannot register unknown HoBo verb "${name}".`, [
				"Register only verbs from docs/reference/cli-verbs.md.",
			]);
		}
		registry.set(name, command);
	}

	return {
		get(verb: string) {
			const command = registry.get(verb);
			if (!command) {
				throw new UsageError(`Cannot dispatch unknown HoBo verb "${verb}".`);
			}
			return command;
		},
		listVerbs() {
			return CANONICAL_VERBS.map((verb) => verb.name);
		},
		isImplemented(verb: string) {
			return registry.get(verb)?.implemented !== false;
		},
	};
}

function stubCommand(verb: string): RegisteredCommand {
	return {
		implemented: false,
		run: async () => stubResult(verb),
	};
}
