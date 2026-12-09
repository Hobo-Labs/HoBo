import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	CI_RUNNER_PLAYWRIGHT_CHROMIUM,
	CI_RUNNER_SYSTEM_PACKAGES,
	playwrightHeadlessShellExecutables,
} from "./ci-runner-contract.mts";
import {
	ensurePlaywrightHeadlessShellArchive,
	headlessShellArchFromHost,
} from "./playwright-headless-shell-archive.mts";

export const HOSTED_PLAYWRIGHT_BROWSERS_ROOT = join(
	process.env.HOME ?? "/tmp",
	".cache",
	"hobo-ci",
	"pw-browsers",
);

export const PLAYWRIGHT_BROWSERS_CACHE_HASH_INPUTS = [
	"pnpm-lock.yaml",
	"scripts/lib/ci-runner-contract.mts",
	"scripts/lib/playwright-headless-shell-install.mts",
	"scripts/lib/playwright-headless-shell-archive.mts",
	"scripts/ci/install-hosted-playwright-browser.mts",
] as const;

export function playwrightHeadlessShellInstallDir(
	browsersRoot = HOSTED_PLAYWRIGHT_BROWSERS_ROOT,
): string {
	return join(
		browsersRoot,
		`chromium_headless_shell-${CI_RUNNER_PLAYWRIGHT_CHROMIUM.revision}`,
	);
}

function headlessShellExecutableOnDisk(
	browsersRoot: string,
): string | undefined {
	for (const candidate of playwrightHeadlessShellExecutables(browsersRoot)) {
		if (!existsSync(candidate)) continue;
		try {
			const st = statSync(candidate);
			if (!st.isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			continue;
		}
	}
	return undefined;
}

export function playwrightHeadlessShellInstalled(
	browsersRoot = HOSTED_PLAYWRIGHT_BROWSERS_ROOT,
): boolean {
	return headlessShellExecutableOnDisk(browsersRoot) !== undefined;
}

export type PlaywrightBrowserSelection =
	| { readonly install: true }
	| { readonly install: false; readonly browsersRoot: string };

export function selectPlaywrightBrowser(
	env: NodeJS.ProcessEnv,
	isInstalled: (root: string) => boolean = playwrightHeadlessShellInstalled,
): PlaywrightBrowserSelection {
	if (
		env.RUNNER_ENVIRONMENT === "github-hosted" ||
		env.HOBO_CI_BOAT_DISPATCH === "true"
	)
		return { install: true };
	const configured = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
	const root = configured || CI_RUNNER_PLAYWRIGHT_CHROMIUM.browsersPath;
	if (root.includes("\n") || root.includes("\r"))
		throw new Error("invalid Playwright browsers path");
	return isInstalled(root)
		? { install: false, browsersRoot: root }
		: { install: true };
}

export function unzipPlaywrightHeadlessShellArchive(
	archive: string,
	installDir: string,
): void {
	mkdirSync(installDir, { recursive: true });
	const result = spawnSync("unzip", ["-q", "-o", archive, "-d", installDir], {
		encoding: "utf8",
	});
	if (result.status !== 0) {
		const detail =
			result.stderr?.trim() || result.stdout?.trim() || "unzip failed";
		throw new Error(`playwright headless-shell unzip failed: ${detail}`);
	}
	writeFileSync(join(installDir, "INSTALLATION_COMPLETE"), `${Date.now()}\n`);
	writeFileSync(join(installDir, "DEPENDENCIES_VALIDATED"), `${Date.now()}\n`);
	const browsersRoot = join(installDir, "..");
	const executable = headlessShellExecutableOnDisk(browsersRoot);
	if (executable === undefined) {
		throw new Error(
			`playwright headless-shell install missing executable under ${installDir}`,
		);
	}
	accessSync(executable, constants.X_OK);
}

export type InstallHostedPlaywrightOptions = Readonly<{
	browsersRoot?: string;
	cacheDir?: string;
	arch?: ReturnType<typeof headlessShellArchFromHost>;
}>;

export function installHostedPlaywrightHeadlessShell(
	options: InstallHostedPlaywrightOptions = {},
): string {
	const browsersRoot = options.browsersRoot ?? HOSTED_PLAYWRIGHT_BROWSERS_ROOT;
	const installDir = playwrightHeadlessShellInstallDir(browsersRoot);
	if (playwrightHeadlessShellInstalled(browsersRoot)) return installDir;
	const arch = options.arch ?? headlessShellArchFromHost(process.arch);
	const cacheDir =
		options.cacheDir ??
		join(process.env.HOME ?? "/tmp", ".cache", "hobo-ci", "playwright");
	const archive = ensurePlaywrightHeadlessShellArchive({ cacheDir, arch });
	unzipPlaywrightHeadlessShellArchive(archive, installDir);
	if (!playwrightHeadlessShellInstalled(browsersRoot)) {
		throw new Error(
			`playwright headless-shell install incomplete at ${installDir}`,
		);
	}
	return installDir;
}

export type CommandResult = Readonly<{
	status: number | null;
	stdout: string;
	stderr: string;
}>;

export type CommandRunner = (
	command: string,
	args: readonly string[],
) => CommandResult;

const runCommand: CommandRunner = (command, args) => {
	const result = spawnSync(command, [...args], {
		encoding: "utf8",
		env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" },
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? result.error?.message ?? "",
	};
};

export function missingSharedLibraries(lddOutput: string): string[] {
	const missing = new Set<string>();
	for (const line of lddOutput.split("\n")) {
		const match = /^\s*(\S+)\s+=>\s+not found/.exec(line);
		if (match?.[1]) missing.add(match[1]);
	}
	return [...missing].sort();
}

export function chromiumRuntimePackages(systemPackages: string): string[] {
	const packages: string[] = [];
	let inSection = false;
	for (const raw of systemPackages.split("\n")) {
		const line = raw.trim();
		if (line.startsWith("#")) {
			if (line.startsWith("# Chromium headless shell runtime libraries"))
				inSection = true;
			else if (inSection && packages.length > 0) break;
			continue;
		}
		if (inSection && line.length > 0) packages.push(line);
	}
	return packages;
}

function lddMissing(executable: string, run: CommandRunner): string[] {
	const result = run("ldd", [executable]);
	return missingSharedLibraries(`${result.stdout}\n${result.stderr}`);
}

export type EnsureRuntimeLibrariesOptions = Readonly<{
	browsersRoot?: string;
	run?: CommandRunner;
	systemPackages?: string;
	isRoot?: boolean;
}>;

export function ensurePlaywrightHeadlessShellRuntimeLibraries(
	options: EnsureRuntimeLibrariesOptions = {},
): readonly string[] {
	const browsersRoot = options.browsersRoot ?? HOSTED_PLAYWRIGHT_BROWSERS_ROOT;
	const run = options.run ?? runCommand;
	const executable = headlessShellExecutableOnDisk(browsersRoot);
	if (executable === undefined)
		throw new Error(`playwright headless-shell missing under ${browsersRoot}`);
	const missing = lddMissing(executable, run);
	if (missing.length === 0) return [];
	const packages = chromiumRuntimePackages(
		options.systemPackages ?? readFileSync(CI_RUNNER_SYSTEM_PACKAGES, "utf8"),
	);
	if (packages.length === 0)
		throw new Error(
			`no Chromium runtime packages listed in ${CI_RUNNER_SYSTEM_PACKAGES}`,
		);
	const isRoot = options.isRoot ?? process.getuid?.() === 0;
	const apt = (args: readonly string[]): void => {
		const [command, argv] = isRoot
			? ["apt-get", args]
			: [
					"sudo",
					["-n", "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", ...args],
				];
		const result = run(command, argv);
		if (result.status !== 0)
			throw new Error(
				`apt-get ${args[0]} failed while installing Chromium runtime libraries (${missing.join(", ")}): ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" | ")}`,
			);
	};
	apt(["update", "-qq"]);
	apt(["install", "-y", "-qq", "--no-install-recommends", ...packages]);
	const stillMissing = lddMissing(executable, run);
	if (stillMissing.length > 0)
		throw new Error(
			`Chromium headless shell still missing ${stillMissing.join(", ")} after installing ${CI_RUNNER_SYSTEM_PACKAGES}`,
		);
	return missing;
}
