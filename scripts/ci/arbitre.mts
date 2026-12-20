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

export const ARBITRE_VERSION = "3.0.0";
export const ARBITRE_ARGS: readonly string[] = [
	"--oneline",
	"--no-online",
	"--shellcheck=",
	"--pyflakes=",
];
const DOWNLOAD_TIMEOUT_MS = 120_000;

export type ArbitreArchive = Readonly<{ name: string; sha256: string }>;
export type ArbitreArchives = Readonly<Record<string, ArbitreArchive>>;

export const ARBITRE_ARCHIVES = {
	"linux-x64": {
		name: `arbitre_${ARBITRE_VERSION}_linux_amd64.tar.gz`,
		sha256: "044b6c032ca208eb68f1a0d2f811ccf212d9cc1b7579ea1b850db130bf358a6d",
	},
	"linux-arm64": {
		name: `arbitre_${ARBITRE_VERSION}_linux_arm64.tar.gz`,
		sha256: "3102ab2308012ea3c82e2ed8b7c6209be533cae444a3f49b730e9649ba96bcac",
	},
	"darwin-x64": {
		name: `arbitre_${ARBITRE_VERSION}_darwin_amd64.tar.gz`,
		sha256: "da470b4cea091cf1d85599a2fbb8449c1072d8fa296f5fead57a79618b248bf2",
	},
	"darwin-arm64": {
		name: `arbitre_${ARBITRE_VERSION}_darwin_arm64.tar.gz`,
		sha256: "85994f7c5d89817c2c06e95d809def4ef98ca921c59270331ff27552e21608f6",
	},
} as const satisfies ArbitreArchives;

export type FetchBytes = (url: string) => Promise<Uint8Array>;

export type EnsureArbitre = Readonly<{
	target: string;
	cacheRoot: string;
	fetchBytes: FetchBytes;
	archives?: ArbitreArchives;
	releaseUrl?: string;
}>;

export function arbitreCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CACHE_HOME;
	const base =
		xdg !== undefined && isAbsolute(xdg)
			? xdg
			: join(env.HOME ?? homedir(), ".cache");
	return join(base, "hobo-arbitre");
}

export function arbitreArchiveFor(
	target: string,
	archives: ArbitreArchives = ARBITRE_ARCHIVES,
): ArbitreArchive {
	const archive = Object.hasOwn(archives, target)
		? archives[target]
		: undefined;
	if (archive === undefined) {
		const supported = Object.keys(archives).sort().join(", ");
		throw new Error(
			`arbitre ${ARBITRE_VERSION} is not pinned for ${target}; supported: ${supported}`,
		);
	}
	return archive;
}

export function sha256Of(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export async function ensureArbitre({
	target,
	cacheRoot,
	fetchBytes,
	archives = ARBITRE_ARCHIVES,
	releaseUrl = `https://github.com/jdx/arbitre/releases/download/v${ARBITRE_VERSION}`,
}: EnsureArbitre): Promise<string> {
	const archive = arbitreArchiveFor(target, archives);
	const home = join(cacheRoot, archive.sha256);
	const binary = join(home, "arbitre");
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
			["-xzf", tarball, "-C", staging, "arbitre"],
			{ encoding: "utf8" },
		);
		if (unpacked.status !== 0) {
			throw new Error(
				`could not unpack arbitre from ${archive.name}: ${unpacked.stderr.trim()}`,
			);
		}
		chmodSync(join(staging, "arbitre"), 0o755);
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
	const binary = await ensureArbitre({
		target: `${process.platform}-${process.arch}`,
		cacheRoot: arbitreCacheRoot(),
		fetchBytes: downloadBytes,
	});
	const run = spawnSync(binary, [...ARBITRE_ARGS, ...process.argv.slice(2)], {
		stdio: "inherit",
	});
	if (run.error !== undefined) throw run.error;
	process.exit(run.status ?? 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((error: Error) => {
		console.error(`arbitre: ${error.message}`);
		process.exit(1);
	});
}
