import { spawnSync } from "node:child_process";

spawnSync("bash", ["-c", "mkdir repo; GIT_TRACE=1 git init repo"]);
