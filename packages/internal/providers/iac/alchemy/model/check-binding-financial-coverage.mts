import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindingFinancialCoverage.tla"), "utf8");
const config = readFileSync(join(root, "BindingFinancialCoverage.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-binding-coverage-"));
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("BindingFinancialCoverage", name),
	);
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
	check("BindingFinancialCoverage", model, config);
	const guard = String.raw`observed # declared \/ ~matching \/ collision`;
	const mutations = [
		[guard, String.raw`FALSE \/ ~matching \/ collision`, "CompleteCoverage"],
		[
			guard,
			String.raw`observed # declared \/ FALSE \/ collision`,
			"CompleteCoverage",
		],
		[
			guard,
			String.raw`observed # declared \/ ~matching \/ FALSE`,
			"CompleteCoverage",
		],
		["ELSE IF ~verified THEN", "ELSE IF FALSE THEN", "CompleteCoverage"],
		[
			String.raw`~ownerPriced \/ ~(separate \subseteq priced)`,
			String.raw`FALSE \/ ~(separate \subseteq priced)`,
			"QuotedCoverage",
		],
		[
			String.raw`~ownerPriced \/ ~(separate \subseteq priced)`,
			String.raw`~ownerPriced \/ FALSE`,
			"QuotedCoverage",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`BindingFinancialCoverageMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"MissingWitness",
		"UnverifiedWitness",
		"UnavailableWitness",
		"IncludedWitness",
		"SeparateWitness",
	])
		check(
			`BindingFinancialCoverage${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
