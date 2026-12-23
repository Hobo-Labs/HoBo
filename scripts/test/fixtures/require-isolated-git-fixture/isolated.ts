import "../../../../test/setup/isolated-git-environment.ts";
import { execFileSync, execSync } from "node:child_process";
import { run } from "./support.ts";

execFileSync("git", ["init"]);
execSync("git commit --allow-empty -m fixture");
run("git", ["config", "user.name", "Fixture"]);
