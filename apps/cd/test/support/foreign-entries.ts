import type { SecretsPort } from "@hobo/identity-core";
import { InfisicalError } from "@hobo/secrets-infisical";

export function withForeignEntries<P extends SecretsPort>(
	port: P,
	foreign: readonly string[],
): P & Required<Pick<SecretsPort, "proveWritable">> {
	const proveWritable = async (names: readonly string[]) => {
		const unmarked = names.filter((name) => foreign.includes(name));
		if (unmarked.length > 0)
			throw new InfisicalError("put secret", "ownership-unproven", {
				detail: `Not HoBo's: ${unmarked.join(", ")}.`,
			});
	};
	return {
		...port,
		proveWritable,
		put: async (name, value) => {
			await proveWritable([name]);
			return port.put(name, value);
		},
	};
}
