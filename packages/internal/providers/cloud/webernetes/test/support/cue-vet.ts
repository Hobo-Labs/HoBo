import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED_CUE = fileURLToPath(
	new URL(
		`../../../../../../../.tools/cue/v0.18.0/${process.platform === "win32" ? "cue.exe" : "cue"}`,
		import.meta.url,
	),
);
export const CUE_BIN =
	process.env.HOBO_CUE_BIN || (existsSync(PINNED_CUE) ? PINNED_CUE : "cue");

export function cueVet(
	cueFile: string,
	definition: string,
	serializedJson: string,
): void {
	const directory = mkdtempSync(join(tmpdir(), "wp13-cue-"));
	try {
		const json = join(directory, "document.json");
		writeFileSync(json, serializedJson);
		execFileSync(
			CUE_BIN,
			[
				"vet",
				fileURLToPath(new URL(`../../data-models/${cueFile}`, import.meta.url)),
				json,
				"-d",
				definition,
			],
			{ stdio: "pipe" },
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
