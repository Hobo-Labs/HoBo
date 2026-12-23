import { spawnSync } from "node:child_process";

export function run(command: string, args: readonly string[]) {
	return spawnSync(command, args);
}
