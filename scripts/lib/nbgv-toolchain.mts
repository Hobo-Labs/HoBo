import { spawn, spawnSync } from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";

export type NbgvToolchainLog = (line: string) => void;

const defaultLog: NbgvToolchainLog = (line) => {
	process.stderr.write(`${line}\n`);
};

export const NBGV_MISE_TOML = "scripts/release/mise.toml";
export const NBGV_MISE_DIR = "scripts/release";

export function nbgvMiseConfigPath(repoRoot: string): string {
	return join(repoRoot, NBGV_MISE_TOML);
}

export function nbgvMiseReleaseDir(repoRoot: string): string {
	return join(repoRoot, NBGV_MISE_DIR);
}

export function nbgvMiseInstallArgv(releaseDir: string): readonly string[] {
	return ["-C", releaseDir, "install", "--locked", "dotnet"];
}

export function nbgvMiseExecPath(
	basePath: string | undefined,
	hostNodeExecPath: string = process.execPath,
): string {
	const nodeDir = dirname(hostNodeExecPath);
	return [nodeDir, ...(basePath ? [basePath] : [])].join(delimiter);
}

export function nbgvMiseExecEnv(
	repoRoot: string,
	base: NodeJS.ProcessEnv = process.env,
	hostNodeExecPath: string = process.execPath,
): NodeJS.ProcessEnv {
	const rootMiseToml = resolve(repoRoot, "mise.toml");
	const existing = base.MISE_IGNORED_CONFIG_PATHS;
	const ignored = existing ? `${rootMiseToml}:${existing}` : rootMiseToml;
	return {
		...base,
		MISE_CONFIG_DIR: nbgvMiseReleaseDir(repoRoot),
		MISE_DOTNET_ISOLATED: "true",
		MISE_IGNORED_CONFIG_PATHS: ignored,
		PATH: nbgvMiseExecPath(base.PATH, hostNodeExecPath),
	};
}

export function nbgvDotnetResolvable(
	repoRoot: string,
	log: NbgvToolchainLog = defaultLog,
): boolean {
	log("nbgv-toolchain: probing mise which dotnet (release scope)");
	const which = spawnSync("mise", ["which", "dotnet"], {
		cwd: repoRoot,
		encoding: "utf8",
		env: nbgvMiseExecEnv(repoRoot),
	});
	if (which.status === 0 && (which.stdout ?? "").trim()) {
		log(`nbgv-toolchain: dotnet already on path: ${which.stdout.trim()}`);
		return true;
	}
	return false;
}

export type EnsureNbgvToolchainOptions = {
	timeoutMs?: number;
	log?: NbgvToolchainLog;
};

export function nbgvInstallAttemptTimeouts(
	timeoutMs: number,
): readonly number[] {
	const short = Math.floor(timeoutMs / 3);
	return [short, short, timeoutMs];
}

function retryNotice(error: Error, attemptsLeft: number): string {
	return `nbgv-toolchain: ${error.message}; retrying (${attemptsLeft} left)`;
}

function trustReleaseMise(repoRoot: string, log: NbgvToolchainLog): void {
	const config = nbgvMiseConfigPath(repoRoot);
	log(`nbgv-toolchain: trusting ${NBGV_MISE_TOML}`);
	const trust = spawnSync("mise", ["trust", "--", config], {
		cwd: repoRoot,
		encoding: "utf8",
	});
	if (trust.status !== 0) {
		throw new Error(
			`mise trust ${NBGV_MISE_TOML} failed: ${trust.stderr || trust.stdout}`,
		);
	}
}

function runMiseInstallSync(
	repoRoot: string,
	releaseDir: string,
	timeoutMs: number,
	log: NbgvToolchainLog,
): void {
	const argv = [...nbgvMiseInstallArgv(releaseDir)];
	log(`nbgv-toolchain: mise ${argv.join(" ")} (timeout ${timeoutMs} ms)`);
	const install = spawnSync("mise", argv, {
		cwd: repoRoot,
		encoding: "utf8",
		stdio: "inherit",
		env: nbgvMiseExecEnv(repoRoot),
		timeout: timeoutMs,
	});
	if (
		install.error &&
		"code" in install.error &&
		install.error.code === "ETIMEDOUT"
	) {
		throw new Error(
			`mise install (${NBGV_MISE_TOML}) timed out after ${timeoutMs} ms`,
		);
	}
	if (install.status !== 0) {
		throw new Error(`mise install (${NBGV_MISE_TOML}) failed`);
	}
	log("nbgv-toolchain: mise install finished");
}

function runMiseInstallWithHeartbeat(
	repoRoot: string,
	releaseDir: string,
	timeoutMs: number,
	log: NbgvToolchainLog,
): Promise<void> {
	const argv = [...nbgvMiseInstallArgv(releaseDir)];
	log(
		`nbgv-toolchain: mise ${argv.join(" ")} (heartbeat 15s, timeout ${timeoutMs} ms)`,
	);
	return new Promise((resolve, reject) => {
		const child = spawn("mise", argv, {
			cwd: repoRoot,
			detached: true,
			stdio: "inherit",
			env: nbgvMiseExecEnv(repoRoot),
		});
		const start = Date.now();
		const heartbeat = setInterval(() => {
			const elapsed = Math.round((Date.now() - start) / 1000);
			log(`nbgv-toolchain: mise install still running (${elapsed}s elapsed)`);
		}, 15_000);
		const timer = setTimeout(() => {
			log("nbgv-toolchain: install timeout — sending SIGTERM to mise");
			if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
		}, timeoutMs);
		child.on("error", (err) => {
			clearInterval(heartbeat);
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code, signal) => {
			clearInterval(heartbeat);
			clearTimeout(timer);
			if (code === 0) {
				log("nbgv-toolchain: mise install finished");
				resolve();
				return;
			}
			if (signal) {
				reject(
					new Error(
						`mise install (${NBGV_MISE_TOML}) timed out or was killed (${signal})`,
					),
				);
				return;
			}
			reject(
				new Error(`mise install (${NBGV_MISE_TOML}) failed with exit ${code}`),
			);
		});
	});
}

export async function ensureNbgvToolchainAsync(
	repoRoot: string,
	options: EnsureNbgvToolchainOptions = {},
): Promise<void> {
	const log = options.log ?? defaultLog;
	const timeoutMs = options.timeoutMs ?? 180_000;
	if (nbgvDotnetResolvable(repoRoot, log)) {
		return;
	}
	trustReleaseMise(repoRoot, log);
	const timeouts = nbgvInstallAttemptTimeouts(timeoutMs);
	for (const [index, attemptMs] of timeouts.entries()) {
		try {
			await runMiseInstallWithHeartbeat(
				repoRoot,
				nbgvMiseReleaseDir(repoRoot),
				attemptMs,
				log,
			);
			break;
		} catch (error) {
			const attemptsLeft = timeouts.length - index - 1;
			if (attemptsLeft === 0 || !(error instanceof Error)) throw error;
			log(retryNotice(error, attemptsLeft));
		}
	}
	if (!nbgvDotnetResolvable(repoRoot, log)) {
		throw new Error(
			`dotnet still not resolvable after mise install (${NBGV_MISE_TOML})`,
		);
	}
}

export function ensureNbgvToolchain(
	repoRoot: string,
	options: EnsureNbgvToolchainOptions = {},
): void {
	const log = options.log ?? defaultLog;
	const timeoutMs = options.timeoutMs ?? 180_000;
	if (nbgvDotnetResolvable(repoRoot, log)) {
		return;
	}
	trustReleaseMise(repoRoot, log);
	const timeouts = nbgvInstallAttemptTimeouts(timeoutMs);
	for (const [index, attemptMs] of timeouts.entries()) {
		try {
			runMiseInstallSync(
				repoRoot,
				nbgvMiseReleaseDir(repoRoot),
				attemptMs,
				log,
			);
			break;
		} catch (error) {
			const attemptsLeft = timeouts.length - index - 1;
			if (attemptsLeft === 0 || !(error instanceof Error)) throw error;
			log(retryNotice(error, attemptsLeft));
		}
	}
	if (!nbgvDotnetResolvable(repoRoot, log)) {
		throw new Error(
			`dotnet still not resolvable after mise install (${NBGV_MISE_TOML})`,
		);
	}
}
