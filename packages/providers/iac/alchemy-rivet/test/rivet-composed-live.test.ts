import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each([
	["web", "yes", "yes", "yes", "yes"],
	["web", "no", "yes", "yes", "yes"],
	["web", "yes", "no", "yes", "yes"],
	["web", "no", "no", "yes", "yes"],
	["ui", "yes", "yes", "yes", "yes"],
	["ui", "no", "yes", "yes", "yes"],
	["ui", "yes", "no", "yes", "yes"],
	["ui", "no", "no", "yes", "yes"],
	["web", "yes", "yes", "no", "yes"],
	["web", "no", "yes", "no", "yes"],
	["web", "yes", "no", "no", "yes"],
	["web", "no", "no", "no", "yes"],
	["ui", "yes", "yes", "no", "yes"],
	["ui", "no", "yes", "no", "yes"],
	["ui", "yes", "no", "no", "yes"],
	["ui", "no", "no", "no", "yes"],
	["web", "yes", "yes", "yes", "no"],
	["ui", "no", "no", "yes", "no"],
	["web", "no", "yes", "no", "no"],
	["ui", "yes", "no", "no", "no"],
] as const)(
	"runs the Alchemy-selected Rivet %s app with queue=%s, topic=%s, kv=%s and data=%s",
	{
		timeout: 100_000,
	},
	async (kind, queue, topic, kv, data) => {
		const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-bindle-"));
		const loader = createRequire(import.meta.url).resolve("tsx");
		const fixture = fileURLToPath(
			new URL("./rivet-composed-live.mjs", import.meta.url),
		);
		try {
			const result = await new Promise<{
				status: number | null;
				output: string;
				timedOut: boolean;
			}>((resolve, reject) => {
				const child = spawn(process.execPath, ["--import", loader, fixture], {
					cwd: directory,
					env: {
						PATH: process.env.PATH,
						TMPDIR: process.env.TMPDIR,
						NODE_ENV: "test",
						HOBO_TEST_APP_KIND: kind,
						HOBO_TEST_QUEUE: queue,
						HOBO_TEST_TOPIC: topic,
						HOBO_TEST_KV: kv,
						HOBO_TEST_DATA: data,
					},
					detached: process.platform !== "win32",
				});
				let output = "";
				let timedOut = false;
				const stop = () => {
					try {
						if (process.platform !== "win32" && child.pid !== undefined)
							process.kill(-child.pid, "SIGKILL");
						else child.kill("SIGKILL");
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
					}
				};
				const timer = setTimeout(() => {
					timedOut = true;
					stop();
				}, 90_000);
				for (const stream of [child.stdout, child.stderr])
					stream.on("data", (chunk) => {
						output = (output + String(chunk)).slice(-20_000);
					});
				child.once("exit", stop);
				child.once("error", (error) => {
					clearTimeout(timer);
					reject(error);
				});
				child.once("close", (status) => {
					clearTimeout(timer);
					resolve({ status, output, timedOut });
				});
			});
			expect(result.timedOut, result.output).toBe(false);
			expect(result.status, result.output).toBe(0);
			expect(result.output).toContain("rivet-composed-live-ok");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
