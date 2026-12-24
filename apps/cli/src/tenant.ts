import { inputOrDefault, readInput } from "@hobo/core/input";
import { checkInputText } from "@hobo/core/input-schemas";

type Environment = Readonly<Record<string, string | undefined>>;

export function readTenant(
	env: Environment,
	name: "HOBO_TENANT" | "HOBO_MCP_TENANT" = "HOBO_TENANT",
): string | undefined {
	return inputOrDefault(
		name,
		readInput(env[name]?.trim() || undefined, checkInputText),
		undefined,
	);
}
