import { type ConfigFieldDef, envField } from "./config-schema.js";
import type { ProviderAnnotation } from "./types.js";

function envAnnotation(
	config: Readonly<Record<string, string | number | boolean>>,
): ProviderAnnotation {
	const entries: [string, string | number | boolean][] = [];
	for (const [key, value] of Object.entries(config)) {
		if (key.length === 0) {
			throw new TypeError("env() keys must be non-empty strings");
		}
		entries.push([key, value]);
	}
	const frozen: Record<string, string | number | boolean> =
		Object.fromEntries(entries);
	return Object.freeze({
		provider: "hobo",
		option: "env",
		config: Object.freeze(frozen),
	});
}

type EnvSurface = typeof envAnnotation & {
	string: typeof envField.string;
	boolean: typeof envField.boolean;
	int: typeof envField.int;
	json: typeof envField.json;
};

export const env: EnvSurface = Object.assign(envAnnotation, {
	string: envField.string,
	boolean: envField.boolean,
	int: envField.int,
	json: envField.json,
});

export type { ConfigFieldDef };
