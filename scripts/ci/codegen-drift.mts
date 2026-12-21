import { createHash, randomUUID } from "node:crypto";
import { type Dirent, lstatSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	checkCodegen,
	preflightBuf,
} from "../../tools/schema-tools/src/codegen.ts";
import { discoverDataModelPackages } from "../../tools/schema-tools/src/discover.ts";
import { parseCodegenArgv } from "../../tools/schema-tools/src/parse.ts";
import type {
	CodegenReport,
	CodegenStatus,
	DataModelPackage,
} from "../../tools/schema-tools/src/types.ts";

type HashSink = { update(data: string | Buffer): void };

async function hashTree(
	hash: HashSink,
	root: string,
	path: string,
	entry: Pick<Dirent, "isFile" | "isDirectory"> | undefined = lstatSync(path, {
		throwIfNoEntry: false,
	}),
): Promise<boolean> {
	if (!entry) return true;
	if (entry.isFile()) {
		hash.update(relative(root, path).replaceAll("\\", "/"));
		hash.update("\0");
		hash.update(await readFile(path));
		hash.update("\0");
		return true;
	}
	if (!entry.isDirectory()) return false;
	const entries = await readdir(path, { withFileTypes: true });
	for (const child of entries.sort((left, right) =>
		left.name.localeCompare(right.name),
	)) {
		if (!(await hashTree(hash, root, join(path, child.name), child)))
			return false;
	}
	return true;
}

function resolvedVersion(lines: readonly string[], dependency: string): string {
	const importer = lines.indexOf("  tools/schema-tools:");
	if (importer === -1)
		throw new Error("tools/schema-tools importer missing from pnpm-lock.yaml");
	for (let index = importer + 1; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (/^ {2}\S/u.test(line)) break;
		if (line !== `      '${dependency}':` && line !== `      ${dependency}:`)
			continue;
		for (let field = index + 1; field < lines.length; field += 1) {
			const candidate = lines[field] ?? "";
			if (/^ {6}\S/u.test(candidate)) break;
			const version = /^ {8}version: (.+)$/u.exec(candidate)?.[1];
			if (version) return version;
		}
	}
	throw new Error(`resolved ${dependency} version missing from pnpm-lock.yaml`);
}

function requiredMatch(
	content: string,
	pattern: RegExp,
	label: string,
): string {
	const value = pattern.exec(content)?.[1];
	if (!value) throw new Error(`${label} version pin missing`);
	return value;
}

async function sharedInputDigest(root: string): Promise<Buffer | undefined> {
	const hash = createHash("sha256");
	for (const path of [
		"tools/cue-ts",
		"tools/schema-tools/package.json",
		"tools/schema-tools/src",
		"buf.gen.yaml",
		"packages/internal/core/kernel/src/cue.ts",
	]) {
		if (!(await hashTree(hash, root, join(root, path)))) return undefined;
	}
	const lockfile = (await readFile(join(root, "pnpm-lock.yaml"), "utf8"))
		.replaceAll("\r\n", "\n")
		.split("\n");
	const miseToml = await readFile(join(root, "mise.toml"), "utf8");
	const miseLock = await readFile(join(root, "mise.lock"), "utf8");
	const versions = [
		resolvedVersion(lockfile, "protoc"),
		resolvedVersion(lockfile, "@bufbuild/protoc-gen-es"),
		process.version,
		requiredMatch(miseToml, /^node = "([^"]+)"$/mu, "mise.toml Node"),
		requiredMatch(
			miseLock,
			/^\[\[tools\.node\]\]\nversion = "([^"]+)"$/mu,
			"mise.lock Node",
		),
		requiredMatch(miseToml, /^go = "([^"]+)"$/mu, "mise.toml Go"),
		requiredMatch(
			miseLock,
			/^\[\[tools\.go\]\]\nversion = "([^"]+)"$/mu,
			"mise.lock Go",
		),
		requiredMatch(miseToml, /^cue = "([^"]+)"$/mu, "mise.toml CUE"),
		requiredMatch(
			miseLock,
			/^\[\[tools\.cue\]\]\nversion = "([^"]+)"$/mu,
			"mise.lock CUE",
		),
	];
	for (const version of versions) hash.update(`version\0${version}\0`);
	hash.update(lockfile.join("\n"));
	return hash.digest();
}

export async function hashCodegenInputs(
	root: string,
	pkg: DataModelPackage,
	shared?: Buffer,
): Promise<string | undefined> {
	const hash = createHash("sha256");
	hash.update(`package\0${pkg.name}\0`);
	for (const path of [
		pkg.dataModelsDir,
		pkg.generatedDir,
		join(pkg.packageDir, "package.json"),
	]) {
		if (!(await hashTree(hash, root, path))) return undefined;
	}
	const digest = shared ?? (await sharedInputDigest(root));
	if (!digest) return undefined;
	hash.update(digest);
	return hash.digest("hex");
}

export type AffectedCodegenOptions = Readonly<{
	repoRoot: string;
	cacheDir?: string;
	env?: Readonly<Record<string, string | undefined>>;
	checkPackage?: (pkg: DataModelPackage) => Promise<CodegenReport>;
	log?: (line: string) => void;
}>;

export type AffectedCodegenResult = Readonly<{
	status: CodegenStatus;
	checked: readonly string[];
	skipped: readonly string[];
	durationMs: number;
}>;

function cacheDirectory(
	root: string,
	env: Readonly<Record<string, string | undefined>>,
	override: string | undefined,
): string {
	if (override) return resolve(root, override);
	if (env.HOBO_CODEGEN_CACHE_DIR)
		return resolve(root, env.HOBO_CODEGEN_CACHE_DIR);
	if (env.TURBO_CACHE_DIR) {
		return resolve(root, env.TURBO_CACHE_DIR, "..", "hobo-codegen-check");
	}
	return join(root, "node_modules", ".cache", "hobo-codegen-check");
}

function stampPath(cacheDir: string, hash: string): string {
	return join(cacheDir, `${hash}.clean`);
}

function stampContent(pkg: DataModelPackage, hash: string): string {
	return `hobo-codegen-clean-v1\n${pkg.name}\n${hash}\n`;
}

async function hasCleanStamp(
	cacheDir: string,
	pkg: DataModelPackage,
	hash: string,
): Promise<boolean> {
	try {
		return (
			(await readFile(stampPath(cacheDir, hash), "utf8")) ===
			stampContent(pkg, hash)
		);
	} catch {
		return false;
	}
}

async function writeCleanStamp(
	cacheDir: string,
	pkg: DataModelPackage,
	hash: string,
): Promise<void> {
	await mkdir(cacheDir, { recursive: true });
	const target = stampPath(cacheDir, hash);
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temporary, stampContent(pkg, hash));
	await rename(temporary, target);
}

export async function runAffectedCodegen(
	options: AffectedCodegenOptions,
): Promise<AffectedCodegenResult> {
	const started = Date.now();
	const root = resolve(options.repoRoot);
	const packages = discoverDataModelPackages(root);
	if (packages.length === 0)
		throw new Error(
			`no data-model packages found under ${join(root, "packages")}`,
		);
	const cacheDir = cacheDirectory(
		root,
		options.env ?? process.env,
		options.cacheDir,
	);
	const log = options.log ?? console.log;
	const invocation = parseCodegenArgv(["--check"], root);
	if (!options.checkPackage) await preflightBuf(invocation);
	const checked: string[] = [];
	const skipped: string[] = [];
	let status: CodegenStatus = "CLEAN";
	const shared = await sharedInputDigest(root);

	const misses: { pkg: DataModelPackage; hash: string | undefined }[] = [];
	for (const pkg of packages) {
		const hash = shared && (await hashCodegenInputs(root, pkg, shared));
		if (hash && (await hasCleanStamp(cacheDir, pkg, hash))) {
			skipped.push(pkg.name);
			log(`codegen: ${pkg.name} HIT ${hash.slice(0, 12)}`);
			continue;
		}

		checked.push(pkg.name);
		misses.push({ pkg, hash });
	}

	function record(report: CodegenReport, name: string) {
		log(`codegen: ${name} MISS ${report.status} ${report.durationMs}ms`);
		for (const entry of report.drift) log(`drift: ${entry.kind} ${entry.path}`);
		for (const violation of report.cueViolations)
			log(
				`cue: ${violation.package}/${violation.constraint}: ${violation.message}`,
			);
		if (report.status === "ERROR" || status === "CLEAN") status = report.status;
	}

	if (!options.checkPackage && misses.length === packages.length) {
		const report = await checkCodegen(invocation);
		record(report, "all");
		if (report.status === "CLEAN")
			await Promise.all(
				misses.map(
					({ pkg, hash }) => hash && writeCleanStamp(cacheDir, pkg, hash),
				),
			);
	} else {
		for (const { pkg, hash } of misses) {
			const report = options.checkPackage
				? await options.checkPackage(pkg)
				: await checkCodegen(
						parseCodegenArgv(["--check", "--filter", pkg.packageDir], root),
					);
			record(report, pkg.name);
			if (hash && report.status === "CLEAN")
				await writeCleanStamp(cacheDir, pkg, hash);
		}
	}

	const durationMs = Date.now() - started;
	log(`status: ${status}`);
	log(`durationMs: ${durationMs}`);
	log(`cache: ${skipped.length} hit(s), ${checked.length} miss(es)`);
	return { status, checked, skipped, durationMs };
}

async function main(): Promise<void> {
	try {
		const result = await runAffectedCodegen({ repoRoot: process.cwd() });
		process.exitCode = result.status === "CLEAN" ? 0 : 1;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) void main();
