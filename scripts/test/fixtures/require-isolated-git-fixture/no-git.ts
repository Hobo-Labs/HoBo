import { execFileSync, spawnSync } from "node:child_process";
import { format } from "node:util";

function describe(command: string, args: readonly string[]): string {
	return [command, ...args].join(" ");
}

execFileSync(process.execPath, ["--version"]);
spawnSync("sh", ["-c", "echo digit > file"]);
describe("git", ["status"]);
format("git", ["status"]);
