import * as processes from "node:child_process";

const GIT = "/usr/bin/git";
processes.spawnSync(GIT, ["init"]);
