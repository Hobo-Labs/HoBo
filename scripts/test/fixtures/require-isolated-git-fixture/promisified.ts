import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
await execute("git", ["init"]);
