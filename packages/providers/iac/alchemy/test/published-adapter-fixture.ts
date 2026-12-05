import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function runPublishedAdapterFixture(
	fixture: URL,
	entry: string,
): string {
	return execFileSync(
		process.execPath,
		[fileURLToPath(fixture), new URL(`../dist/${entry}`, import.meta.url).href],
		{ encoding: "utf8", timeout: 15_000 },
	);
}
