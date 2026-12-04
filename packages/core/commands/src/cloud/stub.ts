import type { CommandResult } from "../types/envelope.js";

/** Unwired commands carry the same failure through human, quiet and JSON output. */
export function stubResult(verb: string): CommandResult {
	return {
		ok: false,
		status: "not_implemented",
		code: "HOBO_CLI_STUB",
		message: `${verb} needs the composed @hobo/cli binary after a workspace build (pnpm exec turbo run build --filter @hobo/cli). This adapter-free shell is a stub, not the local lane.`,
		data: {},
	};
}
