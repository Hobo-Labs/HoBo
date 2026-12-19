import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
	assertRivetEngineSupported,
	loadRivetkit,
	loadRivetkitClient,
} from "../src/load-rivetkit.js";
import { expectRivetEngineFixturePasses } from "./support/live-fixture.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LIVE_FIXTURE = fileURLToPath(
	new URL("./fixtures/rivet3-live.mts", import.meta.url),
);

describe("rivetkit live baremetal", () => {
	it("rejects the unavailable Windows engine before native loading", () => {
		expect(() => assertRivetEngineSupported("win32")).toThrow(
			/no Windows engine binary.*unsupported on win32/,
		);
		expect(() => assertRivetEngineSupported("linux")).not.toThrow();
		expect(() => assertRivetEngineSupported("darwin")).not.toThrow();
	});

	it("loads RivetKit and its client from ESM and CommonJS", {
		timeout: 30_000,
	}, async () => {
		const rivet = await loadRivetkit();
		const client = await loadRivetkitClient();
		expect(rivet.actor).toBeInstanceOf(Function);
		expect(rivet.setup).toBeInstanceOf(Function);
		expect(client.createClient).toBeInstanceOf(Function);
		const result = await new Promise<{
			status: number | null;
			stdout: string;
			stderr: string;
		}>((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[
					"--input-type=commonjs",
					"-e",
					`import("rivetkit").then((m) => {
  if (!(m.actor instanceof Function) || !(m.setup instanceof Function)) {
    throw new Error("cjs dynamic import did not yield actor/setup");
  }
  process.stdout.write("cjs-ok");
}).catch((error) => {
  process.stderr.write(String(error && error.stack || error));
  process.exit(1);
});`,
				],
				{ cwd: PACKAGE_ROOT },
			);
			let stdout = "";
			let stderr = "";
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error("cjs load timeout"));
			}, 15_000);
			child.stdout.on("data", (chunk) => {
				stdout += String(chunk);
			});
			child.stderr.on("data", (chunk) => {
				stderr += String(chunk);
			});
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (status) => {
				clearTimeout(timer);
				resolve({ status, stdout, stderr });
			});
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe("cjs-ok");
	});

	it("persists actor state across an isolated Rivet 3 engine restart", {
		timeout: 65_000,
	}, async () => {
		await expectRivetEngineFixturePasses(LIVE_FIXTURE, "rivet3-live-ok");
	});
});
