import type {} from "../../../../test/setup/isolated-git-environment.ts";
import { execFileSync } from "node:child_process";

execFileSync("git", ["init"]);
