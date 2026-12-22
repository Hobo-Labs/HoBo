import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

const inputs = new Set(["StationFleet", "CdStage", "GhRelayRouter"]);
function localSources(source: URL) {
	const files = new Set([fileURLToPath(source)]);
	for (const file of files) {
		const resolver = createRequire(file);
		const { importedFiles } = ts.preProcessFile(
			readFileSync(file, "utf8"),
			true,
			true,
		);
		for (const { fileName } of importedFiles) {
			if (fileName.startsWith(".") || fileName.startsWith("@hobo/"))
				files.add(resolver.resolve(fileName));
		}
	}
	return files;
}
const prover = createRequire(import.meta.resolve("@alchemy.run/domain/Prove"));
function digest(files: Iterable<string | URL>) {
	const hash = createHash("sha256");
	for (const file of files) {
		const bytes = readFileSync(file);
		hash.update(String(bytes.length)).update(":").update(bytes);
	}
	return hash.digest("hex");
}
const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
export function proofLock(text: string, importers: Set<string>) {
	const header = "\nimporters:\n\n";
	const start = text.indexOf(header);
	const end = text.indexOf("\npackages:\n");
	if (start < 0 || end <= start) return text;
	const sections = text
		.slice(start + header.length, end)
		.trimEnd()
		.split(/\n(?= {2}\S)/);
	const seen = new Set<string>();
	const kept = [];
	for (const section of sections) {
		const key = /^ {2}([a-zA-Z0-9_./-]+):(?: \{\})?\n/.exec(
			`${section}\n`,
		)?.[1];
		if (!key || seen.has(key) || /\n\S/.test(section)) return text;
		seen.add(key);
		if (importers.has(key)) kept.push(section.trimEnd());
	}
	return [...importers].some((name) => !seen.has(name))
		? text
		: [text.slice(0, start), ...kept, text.slice(end)].join("\n");
}
function lockDigest(files: Set<string>) {
	const workspaces = new Set(["."]);
	for (const source of [fileURLToPath(import.meta.url), ...files]) {
		const manifest = findPackageJSON(pathToFileURL(source));
		if (!manifest) throw new Error(`Missing workspace manifest for ${source}`);
		workspaces.add(
			relative(root, dirname(manifest)).split(sep).join("/") || ".",
		);
	}
	return createHash("sha256").update(proofLock(lock, workspaces)).digest("hex");
}
function runtime() {
	const files: (URL | string)[] = [
		new URL("./check-aggregate-proofs.mts", import.meta.url),
		new URL(import.meta.url),
		new URL("./provider-keys.mts", import.meta.url),
		new URL("./fresh-solver.mts", import.meta.url),
		new URL("./proof-components.mts", import.meta.url),
		new URL("./fresh-prover.mts", import.meta.url),
	];
	for (const entry of [
		fileURLToPath(import.meta.resolve("@alchemy.run/domain/Prove")),
		prover.resolve("z3-solver"),
		prover.resolve("oxc-parser"),
		prover.resolve("effect"),
	]) {
		const cwd = dirname(entry);
		for (const file of [
			...globSync("**/*.{js,mjs,cjs,wasm,node}", {
				cwd,
				exclude: ["**/node_modules/**"],
			}),
		].sort())
			files.push(join(cwd, file));
	}
	return createHash("sha256")
		.update(digest(files))
		.update(execFileSync(process.env.HOBO_Z3 ?? "z3", ["-version"]))
		.digest("hex");
}
let dependencies: string | undefined;
export function diagnosticKey(name: string, source: URL, coverage: string) {
	if (!inputs.has(name)) return;
	dependencies ??= runtime();
	const sources = localSources(source);
	const code = digest(sources);
	return createHash("sha256")
		.update(
			JSON.stringify([
				process.version,
				process.platform,
				process.arch,
				dependencies,
				lockDigest(sources),
				name,
				code,
				coverage,
			]),
		)
		.digest("hex");
}
