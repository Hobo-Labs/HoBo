import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
function runtime() {
	const files: (URL | string)[] = [
		new URL("../../../../../../pnpm-lock.yaml", import.meta.url),
		new URL("./check-aggregate-proofs.mts", import.meta.url),
		new URL(import.meta.url),
		new URL("./provider-keys.mts", import.meta.url),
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
	return digest(files);
}
let dependencies: string | undefined;
export function diagnosticKey(name: string, source: URL, coverage: string) {
	if (!inputs.has(name)) return;
	dependencies ??= runtime();
	const code = digest(localSources(source));
	return createHash("sha256")
		.update(
			JSON.stringify([
				process.version,
				process.platform,
				process.arch,
				dependencies,
				name,
				code,
				coverage,
			]),
		)
		.digest("hex");
}
