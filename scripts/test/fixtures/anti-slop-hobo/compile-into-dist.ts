import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";

declare const tsrsCli: string;
declare const scratch: string;
const execFileAsync = promisify(execFile);

await execFileAsync(process.execPath, [tsrsCli, "-p", "tsconfig.json"], {
	cwd: "packages/a",
});
execFileSync("node_modules/.bin/tsrs", ["-p", "tsconfig.build.json"]);
spawnSync("pnpm", ["exec", "tsrs", "-b"]);

await execFileAsync(process.execPath, [tsrsCli, "--noEmit", "-p", scratch]);
execFileSync("node_modules/.bin/tsrs", ["--outDir", scratch, "a.ts"]);
spawnSync("pnpm", ["exec", "vitest", "run"]);
console.log(["tsrs -p tsconfig.json"]);
