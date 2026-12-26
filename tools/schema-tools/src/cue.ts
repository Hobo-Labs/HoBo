import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { arch, homedir, platform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPinned } from "@hobo/core/fetch-pinned";
import { isJsonNumber } from "./json.js";
import type {
	CueVetResult,
	CueViolation,
	DataModelPackage,
	FixtureGroup,
} from "./types.js";

const stagedPin = new URL("../mise.toml", import.meta.url);
const pin = /^cue = "(\d+\.\d+\.\d+)"$/mu.exec(
	readFileSync(
		existsSync(stagedPin)
			? stagedPin
			: new URL("../../../mise.toml", import.meta.url),
		"utf8",
	),
)?.[1];
if (!pin) throw new Error("Missing exact cue version in mise.toml");
const CUE_VERSION = `v${pin}`;

function cuePlatform(os = platform()): string {
	if (os === "linux") return "linux";
	if (os === "darwin") return "darwin";
	if (os === "win32") return "windows";
	throw new Error(`unsupported platform for CUE download: ${os}`);
}

function cueArch(cpu = arch()): string {
	if (cpu === "x64") return "amd64";
	if (cpu === "arm64") return "arm64";
	throw new Error(`unsupported architecture for CUE download: ${cpu}`);
}

export function cueArchiveName(os = platform(), cpu = arch()): string {
	const extension = os === "win32" ? "zip" : "tar.gz";
	return `cue_${CUE_VERSION}_${cuePlatform(os)}_${cueArch(cpu)}.${extension}`;
}

function cachedCuePath(repoRoot: string): string {
	const base = join(repoRoot, ".tools", "cue", CUE_VERSION);
	const binary = platform() === "win32" ? "cue.exe" : "cue";
	return join(base, binary);
}

async function runCommand(
	command: string,
	args: readonly string[],
	cwd?: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolvePromise, reject) => {
		execFile(
			command,
			[...args],
			{
				cwd,
				env: { ...process.env, GOMAXPROCS: process.env.GOMAXPROCS ?? "1" },
				encoding: "utf8",
				maxBuffer: 10 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
					reject(new Error(`command not found: ${command}`));
					return;
				}
				if (error && !isJsonNumber(error.code)) {
					reject(error);
					return;
				}
				const code = isJsonNumber(error?.code) ? error.code : 0;
				resolvePromise({
					stdout: String(stdout),
					stderr: String(stderr),
					code,
				});
			},
		);
	});
}

async function pathCueMatches(cuePath: string): Promise<boolean> {
	try {
		const result = await runCommand(cuePath, ["version"]);
		const version = result.stdout.split(/\r?\n/u)[0]?.trim();
		return (
			result.code === 0 &&
			(version === `cue version ${CUE_VERSION}` ||
				version === `cue version ${CUE_VERSION.slice(1)}`)
		);
	} catch {
		return false;
	}
}

const MISE_LOCK_ENTRY = /^\[[^\]\n]+\]\n(?:[^[\n][^\n]*\n)*/gmu;

export function pinnedCueArchiveDigest(
	miseLock: string,
	archive: string,
): string {
	const url = `https://github.com/cue-lang/cue/releases/download/${CUE_VERSION}/${archive}`;
	for (const [entry] of `${miseLock}\n`.matchAll(MISE_LOCK_ENTRY)) {
		if (!entry.includes(`url = "${url}"`)) continue;
		const checksum = /^checksum = "sha256:([0-9a-f]{64})"$/mu.exec(entry);
		if (checksum?.[1]) return checksum[1];
	}
	throw new Error(
		`mise.lock pins no sha256 for ${archive}; refusing to download CUE ${CUE_VERSION} unverified. Run mise install to put cue on PATH, or update mise.lock with mise lock.`,
	);
}

async function downloadCue(repoRoot: string): Promise<string> {
	const target = cachedCuePath(repoRoot);
	if (existsSync(target)) {
		if (await pathCueMatches(target)) return target;
		throw new Error(
			`Cached CUE at ${target} failed its version check. Expected ${CUE_VERSION}. Run mise install to put the pinned version on PATH.`,
		);
	}

	const os = cuePlatform();
	const archive = cueArchiveName();
	const url = `https://github.com/cue-lang/cue/releases/download/${CUE_VERSION}/${archive}`;
	const cacheDir = join(repoRoot, ".tools", "cue", CUE_VERSION);
	await mkdir(cacheDir, { recursive: true });

	const digest = pinnedCueArchiveDigest(
		await readFile(join(repoRoot, "mise.lock"), "utf8"),
		archive,
	);
	let bytes: Uint8Array;
	try {
		bytes = await fetchPinned(url, digest);
	} catch (error) {
		throw new Error(
			`CUE ${CUE_VERSION} is not cached at ${target} and its pinned download failed. Run mise install to put cue ${CUE_VERSION} on PATH. ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const tarPath = join(cacheDir, archive);
	await writeFile(tarPath, bytes);
	const extractArgs =
		os === "windows"
			? ["-xf", tarPath, "-C", cacheDir]
			: ["-xzf", tarPath, "-C", cacheDir];
	const extract = await runCommand("tar", extractArgs);
	if (extract.code !== 0) {
		throw new Error(`failed to extract CUE archive: ${extract.stderr}`);
	}

	if (!existsSync(target)) {
		throw new Error(`CUE binary missing after extract in ${cacheDir}`);
	}
	await chmod(target, 0o755);
	return target;
}

export async function ensureCueBinary(repoRoot: string): Promise<string> {
	const pathCue = "cue";
	if (await pathCueMatches(pathCue)) return pathCue;
	return downloadCue(repoRoot);
}

function cueDefinitionName(schemaPath: string): string {
	const base = basename(schemaPath, ".cue");
	const pascal = base
		.split("_")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join("");
	return `#${pascal}`;
}

const CUE_PACKAGE_CLAUSE = /^package\s+(\w+)\s*$/m;

async function unifiedSchemas(
	schemas: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
	const packageOf = new Map<string, string | undefined>();
	for (const schema of schemas)
		packageOf.set(
			schema,
			CUE_PACKAGE_CLAUSE.exec(await readFile(schema, "utf8"))?.[1],
		);
	const unified = new Map<string, readonly string[]>();
	for (const schema of schemas) {
		const name = packageOf.get(schema);
		unified.set(
			schema,
			name === undefined
				? [schema]
				: schemas.filter((other) => packageOf.get(other) === name),
		);
	}
	return unified;
}

const UNVETTED_INPUT = [/reference "#\w+" not found/u, /^invalid JSON:/mu];

function isUnvettedInput(output: string): boolean {
	return UNVETTED_INPUT.some((pattern) => pattern.test(output));
}

async function vetFixture(
	cueBinary: string,
	schemaPath: string,
	fixturePath: string,
	pkg: DataModelPackage,
	expectValid: boolean,
	schemaArgs: readonly string[],
): Promise<CueViolation[]> {
	const definition = cueDefinitionName(schemaPath);
	const absoluteFixture = join(pkg.dataModelsDir, fixturePath);
	const result = await runCommand(
		cueBinary,
		["vet", "-d", definition, ...schemaArgs, absoluteFixture],
		pkg.dataModelsDir,
	);
	const passed = result.code === 0;
	const output = result.stderr || result.stdout;
	if (expectValid && passed) return [];
	if (!expectValid && result.code === 1 && !isUnvettedInput(output)) return [];
	if (!passed && result.code !== 1) {
		throw new Error(
			`cue vet exited ${result.code} for ${fixturePath}: ${output}`,
		);
	}

	return [
		{
			package: pkg.name,
			constraint: schemaPath,
			message: expectValid
				? `expected valid fixture ${fixturePath} but cue vet failed: ${output}`
				: passed
					? `expected invalid fixture ${fixturePath} but cue vet passed`
					: `expected invalid fixture ${fixturePath} to violate ${definition} but cue vet could not check it: ${output}`,
		},
	];
}

export async function vetCueConstraints(
	pkg: DataModelPackage,
	repoRoot: string,
): Promise<CueVetResult> {
	return vetPackageFixtures(pkg, await ensureCueBinary(repoRoot));
}

async function fixtureGroups(pkg: DataModelPackage): Promise<FixtureGroup[]> {
	const groups: FixtureGroup[] = [];
	const unified = await unifiedSchemas(pkg.cueSchemas);

	for (const absolute of pkg.cueSchemas) {
		const schemaPath = absolute.slice(pkg.dataModelsDir.length + 1);
		const schemaArgs = unified.get(absolute) ?? [absolute];
		for (const fixtureRoot of [
			"fixtures",
			join("fixtures", basename(schemaPath, ".cue")),
		]) {
			for (const [kind, expectValid] of [
				["valid", true],
				["invalid", false],
			] as const) {
				const directory = join(pkg.dataModelsDir, fixtureRoot, kind);
				if (!existsSync(directory)) continue;
				const fixtures = (await readdir(directory))
					.filter((name) => name.endsWith(".json"))
					.sort();
				const paths = fixtures.map((name) => join(directory, name));
				if (paths.length)
					groups.push({
						schemaPath,
						definition: cueDefinitionName(schemaPath),
						schemas: schemaArgs,
						paths,
						expectValid,
					});
			}
		}
	}
	return groups;
}

export async function vetPackageFixtures(
	pkg: DataModelPackage,
	cueBinary: string,
	batchVet?: (dir: string, groups: readonly FixtureGroup[]) => Promise<boolean>,
): Promise<CueVetResult> {
	const groups = await fixtureGroups(pkg);
	const multiple =
		groups.length > 1 || groups.some((group) => group.paths.length > 1);
	if (batchVet && multiple && (await batchVet(pkg.dataModelsDir, groups)))
		return { ok: true, violations: [] };
	const violations: CueViolation[] = [];
	for (const {
		schemaPath,
		definition,
		schemas,
		paths,
		expectValid,
	} of groups) {
		if (expectValid && paths.length > 1 && paths.join(" ").length < 16000) {
			const batch = await runCommand(
				cueBinary,
				["vet", "-d", definition, ...schemas, ...paths],
				pkg.dataModelsDir,
			);
			if (batch.code === 0) continue;
			if (batch.code !== 1)
				throw new Error(
					`cue vet exited ${batch.code}: ${batch.stderr || batch.stdout}`,
				);
		}
		for (const path of paths) {
			violations.push(
				...(await vetFixture(
					cueBinary,
					schemaPath,
					path.slice(pkg.dataModelsDir.length + 1),
					pkg,
					expectValid,
					schemas,
				)),
			);
		}
	}
	return Object.freeze({
		ok: violations.length === 0,
		violations: Object.freeze(violations),
	});
}

export async function vetReportEnvelope(
	repoRoot: string,
	reportJsonPath: string,
): Promise<CueVetResult> {
	const schemaTools = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const pkg: DataModelPackage = {
		name: "schema-tools",
		packageDir: schemaTools,
		dataModelsDir: join(schemaTools, "data-models"),
		generatedDir: join(schemaTools, "src", "_generated"),
		cueSchemas: [join(schemaTools, "data-models", "codegen_report.cue")],
	};
	const cueBinary = await ensureCueBinary(repoRoot);
	const result = await runCommand(
		cueBinary,
		[
			"vet",
			"-c",
			join(pkg.dataModelsDir, "codegen_report.cue"),
			reportJsonPath,
		],
		pkg.dataModelsDir,
	);
	if (result.code === 0) return { ok: true, violations: [] };
	return {
		ok: false,
		violations: [
			{
				package: "schema-tools",
				constraint: "codegen_report.cue",
				message: result.stderr || result.stdout,
			},
		],
	};
}

export async function withTempDirectory<T>(
	prefix: string,
	run: (dir: string) => Promise<T>,
): Promise<T> {
	const dir = await mkdtemp(join(homedir(), prefix));
	try {
		return await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export async function readFileStat(
	path: string,
): Promise<{ content: string; mtimeMs: number }> {
	const [content, fileStat] = await Promise.all([
		readFile(path, "utf8"),
		stat(path),
	]);
	return { content, mtimeMs: fileStat.mtimeMs };
}
