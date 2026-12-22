import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const manifest = createRequire(import.meta.url).resolve("tsrs/package.json");
export const tsrsCli = join(dirname(manifest), "bin", "tsrs");

export function compileFixture(config: string, noEmit = false): void {
	execFileSync(
		process.execPath,
		[tsrsCli, "--project", config, ...(noEmit ? ["--noEmit"] : [])],
		{
			cwd: dirname(config),
			stdio: ["ignore", "inherit", "inherit"],
		},
	);
}
