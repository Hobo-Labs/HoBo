import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	prepareSourceWorkspace,
	SOURCE_WORKSPACE_INSTALL_ARGS,
	type WorkspaceBuild,
	withStoreDir,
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
			JSON.stringify({ storeDir: "/fleet/pnpm-store/v10" }),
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

	it("installs into the recorded store so pnpm does not ask to purge node_modules", async () => {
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

	it("names the store in an argument every pnpm version reads", () => {
		expect(withStoreDir(["install"], "/fleet/pnpm-store")).toEqual([
			"install",
			"--store-dir=/fleet/pnpm-store",
		]);
		expect(withStoreDir(["install"], undefined)).toEqual(["install"]);
	});
});
