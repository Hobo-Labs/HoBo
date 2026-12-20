import {
	checkInputText,
	inputOrDefault,
	readEnvironment,
} from "./input-schemas.mts";

export function turboConcurrency(env: NodeJS.ProcessEnv = process.env): string {
	return inputOrDefault(
		"HOBO_TURBO_CONCURRENCY",
		readEnvironment(env, "HOBO_TURBO_CONCURRENCY", checkInputText),
		"100%",
	);
}

export function turboConcurrencyArg(
	env: NodeJS.ProcessEnv = process.env,
): string {
	return `--concurrency=${turboConcurrency(env)}`;
}
