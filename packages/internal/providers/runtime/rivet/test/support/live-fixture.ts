import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, inject } from "vitest";

import { assertRivetEngineSupported } from "../../src/load-rivetkit.js";

declare module "vitest" {
	export interface ProvidedContext {
		rivetLiveEngineSlots: number;
	}
}

const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);
const OUTPUT_LIMIT = 20_000;

export interface LiveFixtureRun {
	readonly fixture: string;
	readonly budgetMs: number;
	readonly args?: readonly string[];
	readonly nodeFlags?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
	readonly isolateTemporaryFiles?: boolean;
}

export interface LiveFixtureResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
}

export function assertRivetLiveEngineLane(): number {
	const slots = inject("rivetLiveEngineSlots");
	if (!Number.isInteger(slots) || slots < 1)
		throw new Error(
			"a live Rivet engine fixture runs only in the vitest `live` project, which bounds concurrent engines; name the test file *live*.test.ts",
		);
	return slots;
}

export async function runLiveFixture(
	run: LiveFixtureRun,
): Promise<LiveFixtureResult> {
	assertRivetLiveEngineLane();
	const directory = await mkdtemp(join(tmpdir(), "hobo-rivet-live-"));
	try {
		return await spawnFixture(run, directory);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

function spawnFixture(
	{
		fixture,
		budgetMs,
		args = [],
		nodeFlags = [],
		env = {},
		isolateTemporaryFiles = false,
	}: LiveFixtureRun,
	directory: string,
): Promise<LiveFixtureResult> {
	const childEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
	};
	if (isolateTemporaryFiles) {
		childEnv.TMPDIR = directory;
		childEnv.XDG_CACHE_HOME = directory;
	}
	Object.assign(childEnv, env);
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[
				...nodeFlags,
				"--experimental-transform-types",
				"--import",
				TS_SOURCE_LOADER,
				fixture,
				...args,
			],
			{
				cwd: directory,
				detached: process.platform !== "win32",
				env: childEnv,
			},
		);
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const stopOwnedGroup = () => {
			try {
				if (process.platform !== "win32" && child.pid !== undefined)
					process.kill(-child.pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch (error: unknown) {
				if (error instanceof Error && "code" in error && error.code === "ESRCH")
					return;
				throw error;
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stopOwnedGroup();
		}, budgetMs);
		child.stdout.on("data", (chunk) => {
			stdout = (stdout + String(chunk)).slice(-OUTPUT_LIMIT);
		});
		child.stderr.on("data", (chunk) => {
			stderr = (stderr + String(chunk)).slice(-OUTPUT_LIMIT);
		});
		child.once("exit", stopOwnedGroup);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (status) => {
			clearTimeout(timer);
			resolve({ status, stdout, stderr, timedOut });
		});
	});
}

export async function expectRivetEngineFixturePasses(
	fixture: string,
	marker: string,
): Promise<void> {
	assertRivetEngineSupported();
	const result = await runLiveFixture({
		fixture,
		budgetMs: 55_000,
		env: {
			TOKIO_WORKER_THREADS: "2",
			UV_THREADPOOL_SIZE: "1",
			NODE_OPTIONS: "--v8-pool-size=1",
		},
	});
	expect(result.timedOut, result.stderr).toBe(false);
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	expect(result.stdout).toContain(marker);
}
