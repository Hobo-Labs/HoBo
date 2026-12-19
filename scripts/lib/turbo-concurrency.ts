export function turboConcurrency(env: NodeJS.ProcessEnv = process.env): string {
	return env.HOBO_TURBO_CONCURRENCY?.trim() || "100%";
}

export function turboConcurrencyArg(
	env: NodeJS.ProcessEnv = process.env,
): string {
	return `--concurrency=${turboConcurrency(env)}`;
}
