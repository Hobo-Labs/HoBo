import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ensureNbgvToolchain,
	ensureNbgvToolchainAsync,
	NBGV_MISE_DIR,
	NBGV_MISE_TOML,
	nbgvDotnetResolvable,
	nbgvInstallAttemptTimeouts,
	nbgvMiseExecEnv,
	nbgvMiseExecPath,
	nbgvMiseInstallArgv,
	nbgvMiseReleaseDir,
} from "../lib/nbgv-toolchain.mts";

const root = join(import.meta.dirname, "..", "..");

describe("nbgv toolchain scope", () => {
	it("install argv ends with dotnet only", () => {
		const releaseDir = nbgvMiseReleaseDir(root);
		const argv = [...nbgvMiseInstallArgv(releaseDir)];
		expect(argv).toEqual(["-C", releaseDir, "install", "--locked", "dotnet"]);
		expect(argv.at(-1)).toBe("dotnet");
		expect(argv.filter((arg) => arg === "dotnet")).toEqual(["dotnet"]);
		expect(argv).not.toContain("--config");
		expect(argv).not.toContain("betterleaks");
		expect(argv).not.toContain("syft");
	});

	it("exec uses MISE_CONFIG_DIR from repo root (not exec --config)", () => {
		const releaseDir = join(root, NBGV_MISE_DIR);
		expect(nbgvMiseExecEnv(root, {})).toMatchObject({
			MISE_CONFIG_DIR: releaseDir,
		});
	});

	it("prepends the host node directory when PATH has no node", () => {
		const hostNodeExecPath = "/opt/self-hosted/node/bin/node";
		const barePath = ["/usr/bin", "/bin"].join(delimiter);
		const nodeDir = dirname(hostNodeExecPath);
		expect(barePath.split(delimiter)).not.toContain(nodeDir);
		expect(
			nbgvMiseExecPath(barePath, hostNodeExecPath).split(delimiter)[0],
		).toBe(nodeDir);
		const env = nbgvMiseExecEnv(root, { PATH: barePath }, hostNodeExecPath);
		expect(env.PATH?.split(delimiter)[0]).toBe(nodeDir);
		expect(env.PATH).toBe([nodeDir, barePath].join(delimiter));
	});

	it("exec env ignores the repo root mise.toml", () => {
		const rootToml = resolve(root, "mise.toml");
		expect(nbgvMiseExecEnv(root, {}).MISE_IGNORED_CONFIG_PATHS).toBe(rootToml);
		expect(
			nbgvMiseExecEnv(root, { MISE_IGNORED_CONFIG_PATHS: "" })
				.MISE_IGNORED_CONFIG_PATHS,
		).toBe(rootToml);
		expect(
			nbgvMiseExecEnv(root, {
				MISE_IGNORED_CONFIG_PATHS: "/etc/mise/config.toml",
			}).MISE_IGNORED_CONFIG_PATHS,
		).toBe(`${rootToml}:/etc/mise/config.toml`);
	});

	it("gives the SDK its own directory, so a retry starts empty", () => {
		expect(
			nbgvMiseExecEnv(root, { MISE_DOTNET_ISOLATED: "false" })
				.MISE_DOTNET_ISOLATED,
		).toBe("true");
	});

	it("exposes nbgvDotnetResolvable probe (no throw when dotnet missing)", () => {
		const logs: string[] = [];
		expect(() =>
			nbgvDotnetResolvable(root, (line) => logs.push(line)),
		).not.toThrow();
		expect(logs.some((l) => l.includes("probing mise which dotnet"))).toBe(
			true,
		);
	});

	it("pins dotnet only under scripts/release/mise.toml (not CI runner contract)", () => {
		const rootToml = readFileSync(join(root, "mise.toml"), "utf8");
		const releaseToml = readFileSync(join(root, NBGV_MISE_TOML), "utf8");
		expect(rootToml).not.toMatch(/^dotnet\s*=/m);
		expect(releaseToml).toMatch(/^dotnet\s*=\s*"10\.0\.100"/m);
	});

	it("root mise.toml lists tools that scripts/release/mise.toml does not", () => {
		const rootToml = readFileSync(join(root, "mise.toml"), "utf8");
		const releaseToml = readFileSync(join(root, NBGV_MISE_TOML), "utf8");
		const pins = (toml: string, name: string) =>
			new RegExp(`^${name}\\s*=`, "m").test(toml);
		expect(pins(rootToml, "betterleaks")).toBe(true);
		expect(pins(releaseToml, "betterleaks")).toBe(false);
	});
});

describe("nbgv toolchain install retries", () => {
	let dir: string | undefined;

	afterEach(() => {
		vi.unstubAllEnvs();
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	function fakeMise(install: string) {
		dir = mkdtempSync(join(tmpdir(), "nbgv-mise-"));
		const mise = join(dir, "mise");
		const attempts = join(dir, "attempts");
		const installed = join(dir, "installed");
		writeFileSync(attempts, "");
		writeFileSync(
			mise,
			`#!/bin/sh
case "$1" in
which) [ -f "${installed}" ] && echo /fake/dotnet ;;
trust) exit 0 ;;
*)
	echo attempt >> "${attempts}"
	n=$(wc -l < "${attempts}")
	${install}
	touch "${installed}"
	;;
esac
`,
		);
		chmodSync(mise, 0o755);
		vi.stubEnv("PATH", [dir, process.env.PATH].join(delimiter));
		return () => readFileSync(attempts, "utf8").trim().split("\n").length;
	}

	const stallOnce = '[ "$n" -eq 1 ] && exec sleep 30';
	const failTwice = '[ "$n" -le 2 ] && exit 1';

	it("keeps the whole timeout for the last attempt", () => {
		expect(nbgvInstallAttemptTimeouts(180_000)).toEqual([
			60_000, 60_000, 180_000,
		]);
	});

	it.each([
		["stalls", stallOnce, 2],
		["fails", failTwice, 3],
	])("installs again when a download %s", async (_, install, expected) => {
		const attempts = fakeMise(install);
		const logs: string[] = [];
		await ensureNbgvToolchainAsync(root, {
			timeoutMs: 3_000,
			log: (line) => logs.push(line),
		});
		expect(attempts()).toBe(expected);
		expect(logs.filter((line) => line.includes("retrying"))).toHaveLength(
			expected - 1,
		);
	});

	it("stops the installer a stalled mise started before it retries", async () => {
		const home = mkdtempSync(join(tmpdir(), "nbgv-installer-"));
		const pidFile = join(home, "pid");
		try {
			fakeMise(
				`[ "$n" -eq 1 ] && { sleep 30 & echo $! > "${pidFile}"; wait; }`,
			);
			await ensureNbgvToolchainAsync(root, { timeoutMs: 3_000, log: () => {} });
			const installer = Number(readFileSync(pidFile, "utf8"));
			expect(installer).toBeGreaterThan(0);
			const { stdout } = spawnSync(
				"ps",
				["-o", "stat=", "-p", String(installer)],
				{ encoding: "utf8" },
			);
			expect(stdout.trim()).toMatch(/^(?:Z.*)?$/u);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("installs again when a synchronous download stalls", () => {
		const attempts = fakeMise(stallOnce);
		ensureNbgvToolchain(root, { timeoutMs: 3_000, log: () => {} });
		expect(attempts()).toBe(2);
	});

	it("reports the last failure once every attempt is spent", async () => {
		const attempts = fakeMise("exit 7");
		await expect(
			ensureNbgvToolchainAsync(root, { timeoutMs: 3_000, log: () => {} }),
		).rejects.toThrow("failed with exit 7");
		expect(attempts()).toBe(3);
	});
});
