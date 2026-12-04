import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const ACTIONLINT_VERSION = "1.7.12";
export const ACTIONLINT_ARGS: readonly string[] = [
	"-oneline",
	"-shellcheck=",
	"-pyflakes=",
];
const DOWNLOAD_TIMEOUT_MS = 120_000;

export type ActionlintArchive = Readonly<{ name: string; sha256: string }>;
export type ActionlintArchives = Readonly<Record<string, ActionlintArchive>>;

export const ACTIONLINT_ARCHIVES = {
	"linux-x64": {
		name: `actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz`,
		sha256: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
	},
	"linux-arm64": {
		name: `actionlint_${ACTIONLINT_VERSION}_linux_arm64.tar.gz`,
		sha256: "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
	},
	"darwin-x64": {
		name: `actionlint_${ACTIONLINT_VERSION}_darwin_amd64.tar.gz`,
		sha256: "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
	},
	"darwin-arm64": {
		name: `actionlint_${ACTIONLINT_VERSION}_darwin_arm64.tar.gz`,
		sha256: "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
	},
} as const satisfies ActionlintArchives;

export type FetchBytes = (url: string) => Promise<Uint8Array>;

export type EnsureActionlint = Readonly<{
	target: string;
	cacheRoot: string;
	fetchBytes: FetchBytes;
	archives?: ActionlintArchives;
	releaseUrl?: string;
}>;

export function actionlintCacheRoot(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const xdg = env.XDG_CACHE_HOME;
	const base =
		xdg !== undefined && isAbsolute(xdg)
			? xdg
			: join(env.HOME ?? homedir(), ".cache");
	return join(base, "hobo-actionlint");
}

export function actionlintArchiveFor(
	target: string,
	archives: ActionlintArchives = ACTIONLINT_ARCHIVES,
): ActionlintArchive {
	const archive = Object.hasOwn(archives, target)
		? archives[target]
		: undefined;
	if (archive === undefined) {
		const supported = Object.keys(archives).sort().join(", ");
		throw new Error(
			`actionlint ${ACTIONLINT_VERSION} is not pinned for ${target}; supported: ${supported}`,
		);
	}
	return archive;
}

export function sha256Of(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export async function ensureActionlint({
	target,
	cacheRoot,
	fetchBytes,
	archives = ACTIONLINT_ARCHIVES,
	releaseUrl = `https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}`,
}: EnsureActionlint): Promise<string> {
	const archive = actionlintArchiveFor(target, archives);
	const home = join(cacheRoot, archive.sha256);
	const binary = join(home, "actionlint");
	if (existsSync(binary)) return binary;

	const bytes = await fetchBytes(`${releaseUrl}/${archive.name}`);
	const actual = sha256Of(bytes);
	if (actual !== archive.sha256) {
		throw new Error(
			`${archive.name} has sha256 ${actual}, but the pin is ${archive.sha256}`,
		);
	}

	mkdirSync(cacheRoot, { recursive: true });
	const staging = mkdtempSync(join(cacheRoot, ".staging-"));
	try {
		const tarball = join(staging, archive.name);
		writeFileSync(tarball, bytes);
		const unpacked = spawnSync(
			"tar",
			["-xzf", tarball, "-C", staging, "actionlint"],
			{ encoding: "utf8" },
		);
		if (unpacked.status !== 0) {
			throw new Error(
				`could not unpack actionlint from ${archive.name}: ${unpacked.stderr.trim()}`,
			);
		}
		chmodSync(join(staging, "actionlint"), 0o755);
		rmSync(tarball);
		if (!existsSync(binary)) renameSync(staging, home);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return binary;
}

async function downloadBytes(url: string): Promise<Uint8Array> {
	const response = await fetch(url, {
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`GET ${url} answered ${response.status}`);
	}
	return new Uint8Array(await response.arrayBuffer());
}

async function main(): Promise<void> {
	const binary = await ensureActionlint({
		target: `${process.platform}-${process.arch}`,
		cacheRoot: actionlintCacheRoot(),
		fetchBytes: downloadBytes,
	});
	const run = spawnSync(
		binary,
		[...ACTIONLINT_ARGS, ...process.argv.slice(2)],
		{
			stdio: "inherit",
		},
	);
	if (run.error !== undefined) throw run.error;
	process.exit(run.status ?? 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((error: Error) => {
		console.error(`actionlint: ${error.message}`);
		process.exit(1);
	});
}
