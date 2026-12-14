#!/usr/bin/env node
import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { cdProjectDir } from "./project.js";

const args = process.argv.slice(2);
const lifecycle = new Set(["up", "down", "plan", "status"]);
const forwarded =
	args[0] !== undefined && lifecycle.has(args[0]) && !args.includes("--project")
		? ["cd", ...args, "--project", cdProjectDir()]
		: ["cd", ...args];
function cliCommand(): [string, string[]] {
	if (process.env.HOBO_BIN) return [process.env.HOBO_BIN, forwarded];
	try {
		const script = import.meta.resolve("@hobo-labs/cli/bin");
		return [process.execPath, [fileURLToPath(script), ...forwarded]];
	} catch {
		return ["hobo", forwarded];
	}
}
const [command, argv] = cliCommand();
const child = spawn(command, argv, {
	stdio: "inherit",
});
child.on("error", () => {
	process.stderr.write(
		"hobo-cd: the hobo CLI is not on PATH (npm i -g @hobo-labs/cli@alpha, or set HOBO_BIN).\n",
	);
	process.exitCode = 127;
});
child.on("exit", (code) => {
	process.exitCode = code ?? 1;
});
