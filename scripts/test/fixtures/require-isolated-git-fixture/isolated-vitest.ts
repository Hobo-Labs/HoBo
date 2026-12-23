import type { ExecFileSyncOptions } from "node:child_process";
import "../../../../test/setup/isolated-git-environment.js";
import { execFileSync } from "node:child_process";

export function init(options: ExecFileSyncOptions): void {
	execFileSync("git", ["init"], options);
}
