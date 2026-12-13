import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each([
	{
		kind: "web",
		external: false,
		unavailable: false,
		unknown: false,
		allow: false,
	},
	{
		kind: "ui",
		external: false,
		unavailable: false,
		unknown: false,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: false,
		unknown: false,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: true,
		unknown: false,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: false,
		unknown: true,
		allow: false,
	},
	{
		kind: "web",
		external: true,
		unavailable: false,
		unknown: true,
		allow: true,
	},
] as const)(
	"runs the Rivet $kind app with external=$external unavailable=$unavailable unknown=$unknown allow=$allow",
	{
		timeout: 100_000,
	},
	async ({ kind, external, unavailable, unknown, allow }) => {
		const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-bindle-"));
		const loader = fileURLToPath(
			new URL("../../../../../scripts/lib/ts-loader.mts", import.meta.url),
		);
		const sqliteSetup = fileURLToPath(
			new URL(
				"../../../../../test/setup/install-sqlite-provider.ts",
				import.meta.url,
			),
		);
		const fixture = fileURLToPath(
			new URL("./rivet-bindle-schedule-messaging-live.mjs", import.meta.url),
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
						"--experimental-wasm-stack-switching",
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
							HOBO_TEST_EXTERNAL: external ? "1" : "0",
							HOBO_TEST_EXTERNAL_FAILURE: unavailable ? "1" : "0",
							HOBO_TEST_UNKNOWN_PRICING: unknown ? "1" : "0",
							HOBO_TEST_ALLOW_UNPRICED: allow ? "1" : "0",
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
			expect(result.output).toContain(
				unknown && !allow
					? "rivet-bindle-unknown-pricing-denied-ok"
					: unavailable
						? "rivet-bindle-external-unavailable-ok"
						: "rivet-bindle-schedule-messaging-live-ok",
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
