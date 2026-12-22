import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	SOURCE_WORKSPACE_INSTALL_ARGS,
	workspaceStoreDir,
} from "../src/source-workspace.js";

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

function pnpmMajorVersion(): number {
	const version = pnpm(["--version"], hostEnv);
	expect(version.status, version.stderr).toBe(0);
	const major = Number.parseInt(version.stdout.trim().split(".")[0] ?? "", 10);
	expect(Number.isInteger(major), version.stdout).toBe(true);
	return major;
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
	const installed = pnpm(
		["install", `--store-dir=${path.join(workspace, "ci-store")}`],
		hostEnv,
	);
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

	it("without the purge confirmation setting, pnpm 10 refuses and pnpm 11+ recreates node_modules itself", () => {
		const result = pnpm(
			SOURCE_WORKSPACE_INSTALL_ARGS.filter(
				(arg) => !arg.startsWith(PURGE_SETTING),
			),
			hostEnv,
		);
		const storeDir = workspaceStoreDir(workspace);
		expect(storeDir, "node_modules/.modules.yaml storeDir").toBeDefined();
		if (pnpmMajorVersion() >= 11) {
			expect(result.status, result.stdout).toBe(0);
			expect(result.stdout).toContain("has to be recreated");
			expect(storeDir ?? "").not.toContain("ci-store");
			expect(
				existsSync(
					path.join(
						workspace,
						"app",
						"node_modules",
						"local-dependency",
						"package.json",
					),
				),
			).toBe(true);
		} else {
			expect(result.stdout).toContain(
				"ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY",
			);
			expect(result.status).toBe(1);
			expect(storeDir ?? "").toContain("ci-store");
		}
	});
});
