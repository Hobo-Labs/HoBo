import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./repo-root.js";

export const CUE_VERSION = "v0.18.1";

const OVERRIDE = "HOBO_CUE_BIN";

function pinned(
	binary: string,
	source: string,
	env: NodeJS.ProcessEnv,
): string {
	let output: string;
	try {
		output = execFileSync(binary, ["version"], { encoding: "utf8", env });
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		throw new Error(
			`cue ${CUE_VERSION} not found (${source} ${binary}: ${reason}): run mise install to put cue ${CUE_VERSION} on PATH, or set ${OVERRIDE}`,
		);
	}
	const firstLine = output.split(/\r?\n/u)[0]?.trim() ?? "";
	const found = /^cue version (v?\S+)$/u.exec(firstLine)?.[1];
	if (found?.replace(/^v/u, "") !== CUE_VERSION.slice(1)) {
		const named = found === undefined ? `"${firstLine}"` : `cue ${found}`;
		throw new Error(
			`${source} ${binary} is ${named}, not cue ${CUE_VERSION}: HoBo's CUE schemas are checked against ${CUE_VERSION}`,
		);
	}
	return binary;
}

export function cueBinary(
	env: NodeJS.ProcessEnv = process.env,
	root: string = repoRoot(import.meta.url),
): string {
	const configured = env[OVERRIDE];
	if (configured !== undefined && configured !== "") {
		if (!existsSync(configured))
			throw new Error(
				`${OVERRIDE} names ${configured}, which does not exist: unset it or name cue ${CUE_VERSION}`,
			);
		return pinned(configured, OVERRIDE, env);
	}
	const executable = process.platform === "win32" ? "cue.exe" : "cue";
	const cached = join(root, ".tools", "cue", CUE_VERSION, executable);
	if (existsSync(cached)) return pinned(cached, "the cached", env);
	return pinned("cue", "PATH's", env);
}
