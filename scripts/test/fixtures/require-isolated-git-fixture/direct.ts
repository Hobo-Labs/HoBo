import { execFileSync } from "node:child_process";

execFileSync("git", ["init"]);
execFileSync("git", ["commit", "--allow-empty", "-m", "fixture"]);
