import type { ChildProcess, StdioOptions } from "node:child_process";
import { closeSync, readFileSync } from "node:fs";

export const LOCAL_CONTROL_TOKEN_FD = 3;

export const LOCAL_DEPLOYMENT_WORKER_STDIO: StdioOptions = [
	"ignore",
	"ignore",
	"ignore",
	"pipe",
	"ipc",
];

export function handLocalControlToken(
	child: ChildProcess,
	token: string,
): void {
	const pipe = child.stdio[LOCAL_CONTROL_TOKEN_FD];
	if (pipe === null || pipe === undefined || !("end" in pipe))
		throw new Error("The local control token pipe did not open");
	pipe.on("error", () => {});
	pipe.end(token, () => pipe.destroy());
}

export function readLocalControlToken(): string | undefined {
	let token: string;
	try {
		token = readFileSync(LOCAL_CONTROL_TOKEN_FD, "utf8");
	} catch {
		return undefined;
	}
	closeSync(LOCAL_CONTROL_TOKEN_FD);
	return token === "" ? undefined : token;
}
