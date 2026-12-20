import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SOURCE_WORKSPACE_INSTALL_ARGS } from "../src/source-workspace.js";

const PURGE_SETTING = "--config.confirmModulesPurge";

let workspace: string;
let hostEnv: NodeJS.ProcessEnv;

type PackageManifest = Readonly<{
	name: string;
	version?: string;
	private?: boolean;
	dependencies?: Readonly<Record<string, string>>;
}>;

function writeManifest(directory: string, manifest: PackageManifest) {
	writeFileSync(
		path.join(directory, "package.json"),
		`${JSON.stringify(manifest)}\n`,
	);
}

function pnpm(args: readonly string[], env: NodeJS.ProcessEnv) {
	return spawnSync("pnpm", [...args], {
		cwd: workspace,
		encoding: "utf8",
		env,
	});
}

beforeEach(() => {
	workspace = mkdtempSync(path.join(tmpdir(), "hobo-mcp-source-install-"));
	mkdirSync(path.join(workspace, "app"));
	mkdirSync(path.join(workspace, "local-dependency"));
	writeManifest(workspace, {
		name: "source-install-root",
		private: true,
	});
	writeFileSync(
		path.join(workspace, "pnpm-workspace.yaml"),
		"packages:\n  - app\n",
	);
	writeManifest(path.join(workspace, "app"), {
		name: "app",
		version: "1.0.0",
		dependencies: { "local-dependency": "file:../local-dependency" },
	});
	writeManifest(path.join(workspace, "local-dependency"), {
		name: "local-dependency",
		version: "1.0.0",
	});
	hostEnv = {
		PATH: process.env.PATH ?? "",
		HOME: workspace,
		XDG_DATA_HOME: path.join(workspace, "data"),
		XDG_CACHE_HOME: path.join(workspace, "cache"),
		XDG_CONFIG_HOME: path.join(workspace, "config"),
		XDG_STATE_HOME: path.join(workspace, "state"),
	};
	const installed = pnpm(["install"], {
		...hostEnv,
		npm_config_store_dir: path.join(workspace, "ci-store"),
	});
	expect(installed.status, installed.stderr).toBe(0);
});

afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
});

describe("the source workspace install a host starts without a TTY", () => {
	it("replaces node_modules installed from another pnpm store", () => {
		const result = pnpm(SOURCE_WORKSPACE_INSTALL_ARGS, hostEnv);
		expect(result.status, result.stdout).toBe(0);
	});

	it("is refused by pnpm without the purge confirmation setting", () => {
		const result = pnpm(
			SOURCE_WORKSPACE_INSTALL_ARGS.filter(
				(arg) => !arg.startsWith(PURGE_SETTING),
			),
			hostEnv,
		);
		expect(result.stdout).toContain(
			"ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY",
		);
		expect(result.status).toBe(1);
	});
});
