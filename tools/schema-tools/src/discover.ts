import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { DataModelPackage } from "./types.js";

async function listCueSchemas(dataModelsDir: string): Promise<string[]> {
	const entries = await readdir(dataModelsDir, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".cue"))
		.map((entry) => join(dataModelsDir, entry.name))
		.sort((left, right) => left.localeCompare(right));
}

const DISCOVERY_ROOTS_BESIDE_PACKAGES = ["apps", "tools"];

function workspaceGlobSegments(repoRoot: string): string[][] {
	const manifest = join(repoRoot, "pnpm-workspace.yaml");
	if (!existsSync(manifest)) return [];
	const globs: string[][] = [];
	let inPackages = false;
	for (const line of readFileSync(manifest, "utf8").split(/\r?\n/u)) {
		if (/^packages:\s*$/u.test(line)) {
			inPackages = true;
			continue;
		}
		if (!inPackages) continue;
		const entry = /^\s+-\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/u.exec(line);
		if (entry?.[1]) {
			if (!entry[1].startsWith("!"))
				globs.push(entry[1].split("/").filter((part) => part !== ""));
			continue;
		}
		if (/^\S/u.test(line)) break;
	}
	return globs;
}

function isWorkspaceContainer(
	relativeDir: string,
	globs: readonly (readonly string[])[],
): boolean {
	if (relativeDir === "" || relativeDir.startsWith("..")) return false;
	const segments = relativeDir.split(sep);
	return globs.some(
		(glob) =>
			glob.length > segments.length &&
			segments.every(
				(segment, index) => glob[index] === "*" || glob[index] === segment,
			),
	);
}

function collectCandidates(
	repoRoot: string,
	root: string,
	globs: readonly (readonly string[])[],
	namePrefix: string,
): { name: string; packageDir: string }[] {
	const candidates: { name: string; packageDir: string }[] = [];
	const visit = (directory: string, prefix: string): void => {
		for (const name of readdirSyncSorted(directory)) {
			const packageDir = join(directory, name);
			if (isWorkspaceContainer(relative(repoRoot, packageDir), globs)) {
				visit(packageDir, `${prefix}${name}/`);
				continue;
			}
			candidates.push({ name: `${prefix}${name}`, packageDir });
		}
	};
	visit(root, namePrefix);
	return candidates;
}

export function discoverDataModelPackages(
	repoRoot: string,
	options: {
		packagesRoot?: string | undefined;
		filter?: string | undefined;
	} = {},
): DataModelPackage[] {
	const packagesRoot = resolve(
		options.packagesRoot ?? join(repoRoot, "packages"),
	);
	if (!existsSync(packagesRoot)) return [];

	const globs = workspaceGlobSegments(repoRoot);
	const candidates = collectCandidates(repoRoot, packagesRoot, globs, "");
	if (options.packagesRoot === undefined) {
		for (const root of DISCOVERY_ROOTS_BESIDE_PACKAGES) {
			const absolute = join(repoRoot, root);
			if (existsSync(absolute))
				candidates.push(
					...collectCandidates(repoRoot, absolute, globs, `${root}/`),
				);
		}
	}

	const discovered: DataModelPackage[] = [];
	for (const { name, packageDir } of candidates) {
		if (options.filter && !packageDir.startsWith(resolve(options.filter)))
			continue;
		for (const dataModels of dataModelFolders(packageDir)) {
			discovered.push(
				Object.freeze({
					name: dataModels.module ? `${name}/${dataModels.module}` : name,
					packageDir,
					dataModelsDir: dataModels.dir,
					generatedDir: dataModels.generatedDir,
					cueSchemas: [],
				}),
			);
		}
	}

	return discovered.sort((left, right) => left.name.localeCompare(right.name));
}

export async function hydrateCueSchemas(
	packages: readonly DataModelPackage[],
): Promise<DataModelPackage[]> {
	const hydrated: DataModelPackage[] = [];
	for (const pkg of packages) {
		hydrated.push(
			Object.freeze({
				...pkg,
				cueSchemas: Object.freeze(await listCueSchemas(pkg.dataModelsDir)),
			}),
		);
	}
	return hydrated;
}

function dataModelFolders(
	packageDir: string,
): { dir: string; module: string; generatedDir: string }[] {
	const dataModelsDir = join(packageDir, "data-models");
	const rootGenerated = join(packageDir, "src", "_generated");
	if (existsSync(join(dataModelsDir, "buf.yaml")))
		return [{ dir: dataModelsDir, module: "", generatedDir: rootGenerated }];
	if (!existsSync(dataModelsDir)) return [];
	return readdirSyncSorted(dataModelsDir)
		.filter((module) => existsSync(join(dataModelsDir, module, "buf.yaml")))
		.map((module) => ({
			dir: join(dataModelsDir, module),
			module,
			generatedDir: existsSync(join(packageDir, "src", module))
				? join(packageDir, "src", module, "_generated")
				: rootGenerated,
		}));
}

function readdirSyncSorted(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort((left, right) => left.localeCompare(right));
}
