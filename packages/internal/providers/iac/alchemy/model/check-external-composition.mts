import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ExternalComposition.tla"), "utf8");
const config = readFileSync(join(root, "ExternalComposition.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-external-composition-"));
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("ExternalComposition", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${path}-states`,
			"-config",
			`${path}.cfg`,
			`${path}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${invariant} is violated`)
	)
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(`${name}: ${invariant} counterexample found\n`);
}
try {
	check("ExternalComposition", model, config);
	const guard = String.raw`IF names[1] # names[2] /\ types[1] # types[2] /\ trusted[1] /\ trusted[2]`;
	const mutations = [
		[
			guard,
			String.raw`IF TRUE /\ types[1] # types[2] /\ trusted[1] /\ trusted[2]`,
			"ConfigSafe",
		],
		[
			guard,
			String.raw`IF names[1] # names[2] /\ TRUE /\ trusted[1] /\ trusted[2]`,
			"ConfigSafe",
		],
		[
			guard,
			String.raw`IF names[1] # names[2] /\ types[1] # types[2] /\ TRUE`,
			"ConfigSafe",
		],
		["IF verified[index] THEN", "IF TRUE THEN", "DispatchSafe"],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`ExternalCompositionMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"MappedWitness",
		"MissingWitness",
		"InvalidWitness",
		"UnverifiedWitness",
	])
		check(
			`ExternalComposition${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
