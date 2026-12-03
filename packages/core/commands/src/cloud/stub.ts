import type { CommandResult } from "../types/envelope.js";

export function stubResult(verb: string): CommandResult {
	const legacyOk = process.env.HOBO_STUB_OK === "1";
	return {
		ok: legacyOk,
		status: "not_implemented",
		code: "HOBO_CLI_STUB",
		message: `${verb} needs the composed @hobo/cli binary after a workspace build (pnpm exec turbo run build --filter @hobo/cli). This adapter-free shell is a stub, not the local lane.`,
		data: {},
	};
}
