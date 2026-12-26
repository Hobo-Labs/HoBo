import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as z from "zod";

const START_LIMIT_MS = 10_000;
const script = resolve(".agents/skills/impeccable/scripts/live-server.mjs");
const liveServerInfo = z.object({ port: z.number(), token: z.string() });

export async function startLiveServer(cwd: string) {
	const child = spawn(process.execPath, [script], {
		cwd,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const closed = once(child, "close");
	const stop = async () => {
		child.kill("SIGTERM");
		await closed;
	};
	let output = "";
	let limit: NodeJS.Timeout | undefined;
	try {
		await new Promise<void>((ready, failed) => {
			const read = (chunk: Buffer) => {
				output += chunk.toString();
				if (output.includes("live server running on")) ready();
			};
			child.stdout.on("data", read);
			child.stderr.on("data", read);
			child.once("close", (code, signal) =>
				failed(
					new Error(
						`The live server exited (${signal ?? code}) before it was ready:\n${output}`,
					),
				),
			);
			limit = setTimeout(
				() =>
					failed(
						new Error(
							`The live server was not ready within ${START_LIMIT_MS} ms:\n${output}`,
						),
					),
				START_LIMIT_MS,
			);
		});
		const info = liveServerInfo.parse(
			JSON.parse(
				readFileSync(join(cwd, ".impeccable/live/server.json"), "utf8"),
			),
		);
		return { info, stop };
	} catch (error) {
		await stop();
		throw error;
	} finally {
		clearTimeout(limit);
	}
}
