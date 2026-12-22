const lifecycle = new Set(["up", "down", "plan"]);

export function forwardedArgs(
	group: string,
	args: readonly string[],
	project: () => string,
): string[] {
	return args[0] !== undefined &&
		lifecycle.has(args[0]) &&
		!args.some((arg) => arg === "--project" || arg.startsWith("--project="))
		? [group, ...args, "--project", project()]
		: [group, ...args];
}
