import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	prepareSourceWorkspace,
	SOURCE_WORKSPACE_INSTALL_ARGS,
	turboBuild,
	type WorkspaceBuild,
	withStoreDir,
	workspaceInstalled,
	workspaceStoreDir,
} from "../src/source-workspace.js";

const SOURCE_ENTRY = new URL("../../cli/src/bin/hobo-mcp.ts", import.meta.url)
	.href;

let scratch: string;
beforeAll(() => {
	scratch = mkdtempSync(path.join(tmpdir(), "hobo-mcp-store-"));
});
afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function installedWith(name: string, modules: string): string {
	const root = path.join(scratch, name);
	mkdirSync(path.join(root, "node_modules"), { recursive: true });
	writeFileSync(path.join(root, "node_modules", ".modules.yaml"), modules);
	return root;
}

describe("hobo-mcp reinstalls into the store the workspace already uses", () => {
	it("reads the store base from the recorded versioned store", () => {
		const root = installedWith(
			"versioned",
			JSON.stringify({ storeDir: "/fleet/pnpm-store/v11" }),
		);
		expect(workspaceStoreDir(root)).toBe("/fleet/pnpm-store");
	});

	it("keeps a recorded store that carries no version directory", () => {
		const root = installedWith(
			"plain",
			JSON.stringify({ storeDir: "/fleet/pnpm-store" }),
		);
		expect(workspaceStoreDir(root)).toBe("/fleet/pnpm-store");
	});

	it("names no store when the workspace was never installed", () => {
		expect(workspaceStoreDir(path.join(scratch, "absent"))).toBeUndefined();
	});

	it("installs into the recorded store so pnpm keeps node_modules", async () => {
		const calls: {
			args: readonly string[];
			storeDir: string | undefined;
		}[] = [];
		const build: WorkspaceBuild = async (
			_root,
			args,
			_signal,
			_command,
			storeDir,
		) => {
			calls.push({ args, storeDir });
			return 0;
		};
		await prepareSourceWorkspace(
			SOURCE_ENTRY,
			new AbortController().signal,
			build,
			() => false,
			() => "/fleet/pnpm-store",
		);
		expect(calls[0]).toEqual({
			args: SOURCE_WORKSPACE_INSTALL_ARGS,
			storeDir: "/fleet/pnpm-store",
		});
	});

	it("starts nothing after a failed or cancelled step, and names the step", async () => {
		const missing = () => false;
		for (const [failing, installed, message] of [
			[1, missing, "installing the workspace's locked dependencies failed"],
			[2, missing, "building the workspace packages"],
			[1, () => true, "building the workspace packages"],
		] as const) {
			let step = 0;
			const run = (build: WorkspaceBuild, signal: AbortSignal) => {
				step = 0;
				return prepareSourceWorkspace(SOURCE_ENTRY, signal, build, installed);
			};
			await expect(
				run(
					async () => (++step === failing ? 3 : 0),
					new AbortController().signal,
				),
			).rejects.toThrow(message);
			expect(step).toBe(failing);
			const closed = new AbortController();
			await expect(
				run(async () => {
					if (++step === failing) closed.abort();
					return 0;
				}, closed.signal),
			).rejects.toThrow("the host closed the connection");
			expect(step).toBe(failing);
		}
	});

	it("counts a workspace as installed only when its lock is the installed one", () => {
		const root = installedWith("locked", "{}");
		expect(workspaceInstalled(root)).toBe(false);
		mkdirSync(path.join(root, "node_modules", ".pnpm"));
		writeFileSync(path.join(root, "pnpm-lock.yaml"), "lock: 1\n");
		const recorded = path.join(root, "node_modules", ".pnpm", "lock.yaml");
		writeFileSync(recorded, "lock: 0\n");
		expect(workspaceInstalled(root)).toBe(false);
		writeFileSync(recorded, "lock: 1\n");
		expect(workspaceInstalled(root)).toBe(true);
	});

	it("names the store in an argument", () => {
		expect(withStoreDir(["install"], "/fleet/pnpm-store")).toEqual([
			"install",
			"--store-dir=/fleet/pnpm-store",
		]);
		expect(withStoreDir(["install"], undefined)).toEqual(["install"]);
	});
});

describe("the build command hobo-mcp runs before it starts", () => {
	const run = (script: string, signal = new AbortController().signal) =>
		turboBuild(scratch, ["-e", script], signal, process.execPath);

	it("runs at the workspace root without telemetry and reports the exit code", async () => {
		expect(
			await run(
				`process.exit(process.cwd() === ${JSON.stringify(realpathSync(scratch))} && process.env.TURBO_TELEMETRY_DISABLED === "1" ? 7 : 8)`,
			),
		).toBe(7);
	});

	it("reports a failure for a killed, a missing and a cancelled command", async () => {
		expect(await run("process.kill(process.pid, 'SIGKILL')")).toBe(1);
		expect(await turboBuild(scratch, [], new AbortController().signal)).toBe(1);
		const listeners = process.listenerCount("exit");
		const host = new AbortController();
		const cancelled = run("setInterval(() => {}, 1000)", host.signal);
		host.abort();
		expect(await cancelled).toBe(1);
		expect(process.listenerCount("exit")).toBe(listeners);
	});
});
