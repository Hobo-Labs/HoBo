#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import type { EventEmitter } from "node:events";
import { accessSync, constants, mkdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { readWorkspace, selectBuild } from "../dev/build-workspace.mts";
import { missingSnapshots, parseLockfile } from "../lib/pnpm-lockfile.mts";
import { changedFiles } from "./ci-lanes.mts";
import { mergeQueueEntry } from "./pr-fabric-reuse.mts";
import { turboCacheEmpty } from "./turbo-invoke.mts";
import { validationPart, withoutDocker } from "./validation-pool.mts";
import {
	providerInstallDirs,
	verificationInstallDirs,
} from "./verification-install-scope.mts";
import { planVerification, verificationContext } from "./workflow.mts";

const DEFAULT_TIMEOUT_SECONDS = 180;
const KILL_GRACE_MS = 2_000;
const DIAGNOSTIC_LIMIT = 65_536;
const PLUGIN_BUILD_PACKAGES = ["@hobo/cli", "@hobo/agent-skills"];

export type SpawnedInstall = EventEmitter &
	Readonly<{
		pid?: number | undefined;
		stdout: Readable;
		stderr: Readable;
	}>;

export type InstallSpawner = (
	command: string,
	args: readonly string[],
	options: Readonly<{
		detached: boolean;
		env: NodeJS.ProcessEnv;
	}>,
) => SpawnedInstall;

export type InstallRunOptions = Readonly<{
	env?: NodeJS.ProcessEnv;
	parallelism?: number;
	storeWritable?: (path: string) => boolean;
	spawn?: InstallSpawner;
	now?: () => number;
	schedule?: (callback: () => void, delayMs: number) => () => void;
	killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
	writeOutput?: (stream: "stdout" | "stderr", text: string) => void;
	log?: (line: string) => void;
}>;

type AttemptOutcome =
	| "success"
	| "failed"
	| "timeout"
	| "lockfile-mismatch"
	| "kill-failed";

type AttemptResult = Readonly<{
	status: number;
	outcome: AttemptOutcome;
}>;

export function parseInstallTimeoutSeconds(value: string | undefined): number {
	if (value === undefined) return DEFAULT_TIMEOUT_SECONDS;
	if (!/^[1-9][0-9]*$/u.test(value)) {
		throw new Error(
			"HOBO_PNPM_INSTALL_TIMEOUT_S must be a positive integer number of seconds",
		);
	}
	const seconds = Number(value);
	if (!Number.isSafeInteger(seconds) || seconds * 1_000 > 2_147_483_647) {
		throw new Error(
			"HOBO_PNPM_INSTALL_TIMEOUT_S exceeds the supported timer range",
		);
	}
	return seconds;
}

const PROGRESS_LINE =
	/Progress: resolved (\d+), reused (\d+), downloaded (\d+), added (\d+)/gu;

export function latestProgress(text: string): string | undefined {
	let latest: string | undefined;
	for (const match of text.matchAll(PROGRESS_LINE)) {
		latest = `${match[1]},${match[2]},${match[3]},${match[4]}`;
	}
	return latest;
}

function defaultStoreWritable(path: string): boolean {
	try {
		mkdirSync(path, { recursive: true });
		accessSync(path, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

export function withFleetPnpmStore(
	env: NodeJS.ProcessEnv,
	storeWritable: (path: string) => boolean = defaultStoreWritable,
): NodeJS.ProcessEnv {
	if (env.pnpm_config_store_dir?.trim()) return env;
	const shared = env.HOBO_CI_PNPM_STORE_DIR?.trim() ?? "";
	if (!isAbsolute(shared) || !storeWritable(shared)) return env;
	return { ...env, pnpm_config_store_dir: shared };
}

const defaultSpawn: InstallSpawner = (command, args, options) =>
	spawn(command, args, {
		...options,
		stdio: ["ignore", "pipe", "pipe"],
	});

function defaultSchedule(callback: () => void, delayMs: number): () => void {
	const timer = setTimeout(callback, delayMs);
	return () => clearTimeout(timer);
}

function defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
	if (!Number.isSafeInteger(pid) || pid < 2)
		throw new Error(`refusing to signal process group ${pid}`);
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH")
			return;
		throw error;
	}
}

function errorText(error: Error): string {
	return error.message;
}

async function runAttempt(
	args: readonly string[],
	timeoutMs: number,
	attempt: number,
	startedAt: number,
	options: Required<
		Pick<
			InstallRunOptions,
			"spawn" | "now" | "schedule" | "killProcessGroup" | "writeOutput" | "log"
		>
	>,
	env: NodeJS.ProcessEnv,
): Promise<AttemptResult> {
	const childArgs = ["install", ...args];
	let diagnostics = "";
	const result = await new Promise<AttemptResult>((resolveResult) => {
		let child: SpawnedInstall;
		try {
			child = options.spawn("pnpm", childArgs, {
				detached: true,
				env,
			});
		} catch (error) {
			options.writeOutput(
				"stderr",
				`${errorText(error instanceof Error ? error : new Error(String(error)))}\n`,
			);
			resolveResult({ status: 1, outcome: "failed" });
			return;
		}

		let settled = false;
		let timedOut = false;
		let cancelDeadline = () => {};
		let cancelKill: (() => void) | undefined;
		let progress: string | undefined;
		const capture = (stream: "stdout" | "stderr", text: string) => {
			options.writeOutput(stream, text);
			diagnostics = `${diagnostics}${text}`.slice(-DIAGNOSTIC_LIMIT);
			const latest = latestProgress(diagnostics);
			if (latest !== undefined && latest !== progress && !timedOut) {
				progress = latest;
				cancelDeadline();
				armDeadline();
			}
		};
		child.stdout.on("data", (chunk: Buffer | string) =>
			capture("stdout", chunk.toString()),
		);
		child.stderr.on("data", (chunk: Buffer | string) =>
			capture("stderr", chunk.toString()),
		);

		const finish = (code: number | null, forcedOutcome?: AttemptOutcome) => {
			if (settled) return;
			settled = true;
			cancelDeadline();
			cancelKill?.();
			const lockfileMismatch =
				code !== 0 &&
				/ERR_PNPM_(?:FROZEN_LOCKFILE_WITH_)?OUTDATED_LOCKFILE|frozen[ -]lockfile violation/iu.test(
					diagnostics,
				);
			resolveResult({
				status: code ?? 1,
				outcome:
					forcedOutcome ??
					(timedOut
						? "timeout"
						: code === 0
							? "success"
							: lockfileMismatch
								? "lockfile-mismatch"
								: "failed"),
			});
		};
		const signalGroup = (signal: NodeJS.Signals): boolean => {
			if (child.pid === undefined) {
				options.writeOutput("stderr", "pnpm child has no process id\n");
				finish(1, "kill-failed");
				return false;
			}
			try {
				options.killProcessGroup(child.pid, signal);
				return true;
			} catch (error) {
				options.writeOutput(
					"stderr",
					`failed to send ${signal} to pnpm process group: ${errorText(error instanceof Error ? error : new Error(String(error)))}\n`,
				);
				finish(1, "kill-failed");
				return false;
			}
		};

		child.once("error", (error: Error) => {
			options.writeOutput("stderr", `${error.message}\n`);
			finish(null);
		});
		child.once("close", (code: number | null) => finish(code));
		function armDeadline(): void {
			cancelDeadline = options.schedule(() => {
				if (settled) return;
				timedOut = true;
				if (!signalGroup("SIGTERM")) return;
				cancelKill = options.schedule(() => {
					if (!settled) signalGroup("SIGKILL");
				}, KILL_GRACE_MS);
			}, timeoutMs);
		}
		armDeadline();
	});
	const [resolved, reused, downloaded, added] =
		latestProgress(diagnostics)?.split(",").map(Number) ?? [];
	options.log(
		JSON.stringify({
			attempt,
			resolved,
			reused,
			downloaded,
			added,
			args: childArgs,
			outcome: result.outcome,
			durationMs: options.now() - startedAt,
		}),
	);
	return result;
}

export async function runPnpmInstall(
	args: readonly string[],
	runOptions: InstallRunOptions = {},
): Promise<number> {
	const storeEnv = withFleetPnpmStore(
		runOptions.env ?? process.env,
		runOptions.storeWritable,
	);
	const pluginOnly = storeEnv.HOBO_CI_PLUGIN_DEPENDENCIES_ONLY === "true";
	const workers = Math.max(
		2,
		Math.min(8, 2 * (runOptions.parallelism ?? availableParallelism())),
	);
	const bounded =
		pluginOnly ||
		storeEnv.HOBO_CI_SCOPE_INSTALL === "true" ||
		Boolean(storeEnv.HOBO_CI_PRICING_FILTERS);
	const env = bounded
		? { ...storeEnv, PNPM_MAX_WORKERS: String(workers) }
		: storeEnv;
	const installArgs = bounded
		? [
				...args,
				...(pluginOnly
					? [
							"--config.ignore-dep-scripts=true",
							"--config.prefer-symlinked-executables=true",
						]
					: []),
				`--network-concurrency=${workers * 4}`,
				`--child-concurrency=${workers}`,
			]
		: args;
	const timeoutSeconds = parseInstallTimeoutSeconds(
		env.HOBO_PNPM_INSTALL_TIMEOUT_S,
	);
	const options = {
		spawn: runOptions.spawn ?? defaultSpawn,
		now: runOptions.now ?? Date.now,
		schedule: runOptions.schedule ?? defaultSchedule,
		killProcessGroup: runOptions.killProcessGroup ?? defaultKillProcessGroup,
		writeOutput:
			runOptions.writeOutput ??
			((stream: "stdout" | "stderr", text: string) => {
				process[stream].write(text);
			}),
		log: runOptions.log ?? ((line: string) => console.log(line)),
	};

	let finalStatus = 1;
	for (const attempt of [1, 2]) {
		const attemptArgs =
			attempt === 1 || installArgs.includes("--prefer-offline")
				? installArgs
				: [...installArgs, "--prefer-offline"];
		const result = await runAttempt(
			attemptArgs,
			timeoutSeconds * 1_000,
			attempt,
			options.now(),
			options,
			env,
		);
		finalStatus = result.status;
		if (
			result.status === 0 ||
			result.outcome === "lockfile-mismatch" ||
			result.outcome === "kill-failed"
		)
			return result.status;
	}
	return finalStatus;
}

export type LockfileReader = (path: string) => string | undefined;

const readLockfile: LockfileReader = (path) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
};

export function committedLockfileIssue(
	args: readonly string[],
	root: string,
	read: LockfileReader = readLockfile,
): string | undefined {
	if (args.includes("--filter") || args.includes("--lockfile-only"))
		return undefined;
	const committed = read(join(root, "pnpm-lock.yaml"));
	const installed = read(join(root, "node_modules", ".pnpm", "lock.yaml"));
	if (committed === undefined || installed === undefined) return undefined;
	if (committed === installed) return undefined;
	return "pnpm-lock.yaml is not in the form pnpm writes: it differs from node_modules/.pnpm/lock.yaml after a full install. Run pnpm install --lockfile-only --offline and commit the result.";
}

const REPAIR =
	"merge origin/main into the branch, run pnpm install --lockfile-only --fix-lockfile, commit pnpm-lock.yaml and push";

export function brokenLockfileAdvice(
	lockfile: string,
	group?: Readonly<{ pull: number; baseLockfile: string | undefined }>,
): string | undefined {
	const [missing] = missingSnapshots(parseLockfile(lockfile));
	if (missing === undefined) return undefined;
	const broken = `pnpm-lock.yaml has no entry for ${missing}, which it still refers to. Git merged two lockfile changes as text`;
	if (!group) return `${broken}. To repair it, ${REPAIR}.`;
	if (group.baseLockfile === undefined)
		return `${broken}. The group's base could not be read, so PR #${group.pull} or an entry ahead of it may have caused this. In the pull request that did, ${REPAIR}.`;
	return missingSnapshots(parseLockfile(group.baseLockfile)).includes(missing)
		? `${broken} in an entry ahead of PR #${group.pull}, which did not cause this and needs no change. Queue it again if it left the queue.`
		: `${broken} when PR #${group.pull} joined the queue. Take it out of the queue, ${REPAIR}, then queue it once the gate passes.`;
}

function lockfileAtGroupBase(base: string): string | undefined {
	const read = spawnSync(
		"git",
		["cat-file", "blob", "--end-of-options", `${base}:pnpm-lock.yaml`],
		{
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	return read.status === 0 ? read.stdout : undefined;
}

function checkoutLockfileAdvice(env: NodeJS.ProcessEnv): string | undefined {
	const lockfile = readLockfile("pnpm-lock.yaml");
	if (lockfile === undefined) return undefined;
	const entry = mergeQueueEntry(env.GITHUB_REF ?? "");
	return brokenLockfileAdvice(
		lockfile,
		entry && {
			pull: entry.number,
			baseLockfile: lockfileAtGroupBase(entry.base),
		},
	);
}

export async function installWithPluginTools(
	planned: readonly string[],
	install: () => Promise<number>,
	prepare: () => Promise<void> = async () => {
		const { prepareNbgvToolchain } = await import(
			"../release/ensure-nbgv-toolchain.mts"
		);
		await prepareNbgvToolchain();
	},
	cold = turboCacheEmpty(),
): Promise<number> {
	if (!cold || !planned.includes("pr-gate-validation")) return install();
	const [packages, tools] = await Promise.allSettled([install(), prepare()]);
	if (packages.status === "rejected") throw packages.reason;
	if (packages.value !== 0) return packages.value;
	if (tools.status === "rejected") throw tools.reason;
	return 0;
}

const invokedPath = process.argv[1];
if (
	invokedPath &&
	import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
	try {
		const args = process.argv.slice(2);
		let lanes: readonly string[] = [];
		if (process.env.HOBO_CI_PROVIDER) {
			const dirs = providerInstallDirs(process.env.HOBO_CI_PROVIDER);
			console.log(
				"Provider install selected",
				dirs.length,
				"workspace projects",
			);
			for (const dir of dirs) args.push("--filter", dir);
		} else if (process.env.HOBO_CI_PLUGIN_DEPENDENCIES_ONLY === "true") {
			if (process.env.HOBO_CI_SCOPE_INSTALL === "true")
				lanes = ["pr-gate-validation"];
			const packages = selectBuild(
				readWorkspace(),
				PLUGIN_BUILD_PACKAGES,
				true,
			);
			args.push("--filter", ".");
			for (const pkg of packages) args.push("--filter", `./${pkg.dir}`);
		} else if (
			process.env.HOBO_CI_SCOPE_INSTALL === "true" ||
			process.env.HOBO_CI_PRICING_FILTERS
		) {
			try {
				let dirs: string[] | undefined;
				if (process.env.HOBO_CI_PRICING_FILTERS) {
					const { pricingInstallDirs } = await import("./pricing-check.mts");
					dirs = pricingInstallDirs(process.env.HOBO_CI_PRICING_FILTERS);
				} else {
					const { event, base } = verificationContext();
					const selected = planVerification(event, base);
					const planned =
						validationPart(withoutDocker(selected.planned), process.env) ??
						selected.planned;
					lanes = planned;
					dirs = verificationInstallDirs({ planned }, base, event);
					const lane = planned[0];
					if (
						!dirs &&
						event === "pull_request" &&
						planned.length === 1 &&
						lane?.startsWith("pricing-gate:") &&
						process.env.HOBO_TURBO_USE_AFFECTED !== "1"
					) {
						const { isolatedPricingInstallDirs } = await import(
							"./pricing-check.mts"
						);
						dirs = isolatedPricingInstallDirs(lane, changedFiles(base));
					}
				}
				if (dirs) {
					console.log(
						`Installing dependencies for ${dirs.length} workspace projects`,
					);
					for (const dir of dirs) args.push("--filter", dir);
				} else {
					console.log("The selected checks need a full workspace install");
				}
			} catch (error) {
				console.warn(`Full workspace install: ${String(error)}`);
			}
		}
		const status = await installWithPluginTools(lanes, () =>
			runPnpmInstall(args),
		);
		const brokenLockfile =
			status === 0 ? undefined : checkoutLockfileAdvice(process.env);
		if (brokenLockfile !== undefined)
			console.error(`::error title=Broken lockfile::${brokenLockfile}`);
		const lockfileIssue =
			status === 0 ? committedLockfileIssue(args, process.cwd()) : undefined;
		if (lockfileIssue !== undefined)
			console.error(`::error title=hobo-ci-lockfile-form::${lockfileIssue}`);
		process.exitCode = lockfileIssue === undefined ? status : 1;
	} catch (error) {
		console.error(
			errorText(error instanceof Error ? error : new Error(String(error))),
		);
		process.exitCode = 1;
	}
}
