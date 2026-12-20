import type { CommandResult } from "@hobo/cli-shell";
import type { CodegenError } from "@hobo/codegen";
import { isJsonString } from "@hobo/core/json";

type CodegenVerb = "codegen" | "stub";

function remediationFor(verb: CodegenVerb, error: CodegenError): string[] {
	switch (error.code) {
		case "HOBO_CODEGEN_DRIFT":
			return [
				`Run \`hobo ${verb}\` to rewrite the checked-in src/_generated/ tree from your project sources.`,
			];
		case "HOBO_CODEGEN_BUSY":
			return [
				`Wait for the other codegen run to finish, then run \`hobo ${verb}\` again.`,
			];
		case "HOBO_CODEGEN_UNSAFE_PATH":
			return [
				"Point the codegen layout at distinct project-relative paths that do not pass through symbolic links.",
			];
		default: {
			const file = error.detail.file;
			return [
				isJsonString(file)
					? `Fix the error reported in ${file}, then run \`hobo ${verb}\` again.`
					: `Fix the reported error in your project sources, then run \`hobo ${verb}\` again.`,
			];
		}
	}
}

export function codegenFailure(
	verb: CodegenVerb,
	error: CodegenError,
): CommandResult {
	return {
		ok: false,
		status: "error",
		code: error.code,
		message: error.message,
		remediation: remediationFor(verb, error),
		data: { command: verb, detail: error.detail },
	};
}
