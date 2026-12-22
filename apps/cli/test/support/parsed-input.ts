import { parseArgv } from "@hobo/cli-shell";

export type NamedFlags = Readonly<
	Record<string, string | number | boolean | undefined>
>;

export function parsedInput(
	verb: string,
	args: readonly string[],
	flags: NamedFlags = {},
	cwd = "/tmp",
) {
	const options = Object.entries(flags).flatMap(([name, value]) =>
		value === undefined || value === false
			? []
			: value === true
				? [`--${name}`]
				: [`--${name}`, String(value)],
	);
	const request = parseArgv([verb, ...args, ...options], { cwd });
	return { verb, args: request.args, flags: request.flags };
}
