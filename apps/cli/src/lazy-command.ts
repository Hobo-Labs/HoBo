import type { VerbName } from "@hobo/cli-shell";
import type { CommandModule } from "@hobo/commands";

export function lazyCommand<V extends VerbName>(
	load: () => Promise<CommandModule<V>>,
): CommandModule<V> {
	let command: Promise<CommandModule<V>> | undefined;
	return {
		implemented: true,
		run: async (input) => {
			command ??= load();
			return (await command).run(input);
		},
	};
}
