import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "@hobo/repo-root";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const daemon = join(packageRoot, "scripts/isolated-worker-daemon.mts");

describe("isolated-worker-daemon.mts startup imports", {
	timeout: 60_000,
}, () => {
	function run(env: Readonly<Record<string, string>>) {
		const inherited = Object.fromEntries(
			Object.entries(process.env).filter(
				([name]) => !name.startsWith("HOBO_CI_") && name !== "DATABASE_URL",
			),
		);
		const result = spawnSync(
			process.execPath,
			["--experimental-strip-types", daemon],
			{
				cwd: repoRoot(import.meta.url),
				encoding: "utf8",
				env: {
					...inherited,
					NODE_OPTIONS: "",
					HOBO_CI_WORKER_BUILD: "0",
					...env,
				},
			},
		);
		return `${result.stdout}\n${result.stderr}`;
	}

	it("resolves @hobo/ci-gh-actions under node --experimental-strip-types", () => {
		const combined = run({});
		expect(combined).not.toMatch(/ERR_MODULE_NOT_FOUND/u);
		expect(combined).toMatch(/missing HOBO_CI_GITHUB_APP_ID/u);
	});

	it("refuses a shared Postgres store: the worker's journal is SQLite only", () => {
		expect(run({ HOBO_CI_STORE: "postgres" })).toMatch(
			/HOBO_CI_STORE is invalid/u,
		);
	});

	it("refuses to start, and says why, when it cannot build what it imports", () => {
		const empty = mkdtempSync(join(tmpdir(), "hobo-worker-path-"));
		onTestFinished(() => rmSync(empty, { recursive: true, force: true }));
		const result = spawnSync(
			process.execPath,
			["--experimental-strip-types", daemon],
			{
				cwd: repoRoot(import.meta.url),
				encoding: "utf8",
				env: { PATH: empty, HOME: empty, NODE_OPTIONS: "" },
			},
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/hobo_ci_isolated_worker_start_failed.*cannot build @hobo\/ci-gh-actions.*put pnpm on PATH/u,
		);
		expect(result.stderr).not.toMatch(/missing HOBO_CI_GITHUB_APP_ID/u);
	});

	type FakePnpm = { readonly bin: string; readonly log: string };

	function fakePnpm(): FakePnpm {
		const bin = mkdtempSync(join(tmpdir(), "hobo-worker-pnpm-"));
		onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
		const log = join(bin, "argv.json");
		writeFileSync(
			join(bin, "pnpm"),
			`#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(3);\n`,
		);
		chmodSync(join(bin, "pnpm"), 0o755);
		return { bin, log };
	}

	function startWithConcurrency({ bin, log }: FakePnpm, setting: string) {
		rmSync(log, { force: true });
		const result = spawnSync(
			process.execPath,
			["--experimental-strip-types", daemon],
			{
				cwd: repoRoot(import.meta.url),
				encoding: "utf8",
				env: {
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					HOME: bin,
					NODE_OPTIONS: "",
					HOBO_TURBO_CONCURRENCY: setting,
				},
			},
		);
		const argv: unknown = existsSync(log)
			? JSON.parse(readFileSync(log, "utf8"))
			: undefined;
		return { result, argv };
	}

	const turboBuild = (concurrency: string) => [
		"exec",
		"turbo",
		"run",
		"build",
		"--filter=@hobo/ci-gh-actions",
		"--output-logs=errors-only",
		`--concurrency=${concurrency}`,
	];

	const visible = fc
		.string({ minLength: 1, maxLength: 12 })
		.filter((value) => /^[!-~](?:[ -~]*[!-~])?$/u.test(value));

	it("passes the turbo concurrency setting to turbo as one bound option", () => {
		const pnpm = fakePnpm();
		fc.assert(
			fc.property(visible, (setting) => {
				const { result, argv } = startWithConcurrency(pnpm, setting);
				expect(result.status).toBe(1);
				expect(argv).toEqual(turboBuild(setting));
			}),
			{ numRuns: 12 },
		);
	});

	it("refuses a turbo concurrency setting with blank ends before running pnpm", () => {
		const pnpm = fakePnpm();
		fc.assert(
			fc.property(
				visible,
				fc.constantFrom(" ", "  "),
				fc.boolean(),
				(core, blank, leading) => {
					const setting = leading ? `${blank}${core}` : `${core}${blank}`;
					const { result, argv } = startWithConcurrency(pnpm, setting);
					expect(result.status).toBe(1);
					expect(result.stderr).toMatch(/HOBO_TURBO_CONCURRENCY is invalid/u);
					expect(argv).toBeUndefined();
				},
			),
			{ numRuns: 8 },
		);
	});

	it("builds with the default concurrency when the setting is empty", () => {
		const { result, argv } = startWithConcurrency(fakePnpm(), "");
		expect(result.status).toBe(1);
		expect(argv).toEqual(turboBuild("100%"));
	});
});
