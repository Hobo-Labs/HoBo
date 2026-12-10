import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each([
	["web", false],
	["ui", false],
	["web", true],
	["ui", true],
] as const)(
	"runs the budget-admitted Rivet %s app (topicless: %s)",
	{
		timeout: 100_000,
	},
	async (kind, topicless) => {
		const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-bindle-"));
		const loader = createRequire(import.meta.url).resolve(
			"@hobo/testing-contract-harness/ts-source-loader",
		);
		const sqliteSetup = fileURLToPath(
			new URL(
				"../../../../../test/setup/install-sqlite-provider.ts",
				import.meta.url,
			),
		);
		const fixture = fileURLToPath(
			new URL("./rivet-bindle-messaging-live.mjs", import.meta.url),
		);
		try {
			const result = await new Promise<{
				status: number | null;
				output: string;
				timedOut: boolean;
			}>((resolve, reject) => {
				const child = spawn(
					process.execPath,
					[
						"--experimental-transform-types",
						"--import",
						loader,
						"--import",
						sqliteSetup,
						fixture,
					],
					{
						cwd: directory,
						env: {
							PATH: process.env.PATH,
							TMPDIR: process.env.TMPDIR,
							NODE_ENV: "test",
							HOBO_TEST_APP_KIND: kind,
							HOBO_TEST_TOPICLESS: topicless ? "1" : "0",
						},
						detached: process.platform !== "win32",
					},
				);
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
			expect(result.output).toContain("rivet-bindle-messaging-budget-live-ok");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
