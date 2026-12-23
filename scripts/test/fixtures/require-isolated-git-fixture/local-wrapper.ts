import { spawnSync } from "node:child_process";

function run(command: string, args: readonly string[]) {
	return spawnSync(command, args);
}

run("git", ["init"]);
