import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "YardQuoteEnumeration.tla"), "utf8");
const config = readFileSync(join(root, "YardQuoteEnumeration.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-yard-quote-enumeration-model-"),
);

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("YardQuoteEnumeration", name));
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
	check("YardQuoteEnumeration", model, config);
	for (const [index, [before, after, invariant]] of [
		["Cardinality(first) * Cardinality(second) <= Limit", "TRUE", "Bounded"],
		[
			String.raw`plans' = first \X second`,
			String.raw`plans' = {CHOOSE p \in first \X second: TRUE}`,
			"Complete",
		],
		[
			String.raw`Reject == /\ phase = "ready"
          /\ Cardinality(first) * Cardinality(second) > Limit`,
			String.raw`Reject == /\ phase = "ready"
          /\ TRUE`,
			"NoFalseRejection",
		],
	].entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`YardQuoteEnumerationMutation${index}`,
			model.replace(before, after),
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nCONSTANTS Choices = {"a", "b", "c"}\n          Limit = 4\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessEnumeration",
		"WitnessOverflow",
	].entries())
		check(
			`YardQuoteEnumerationWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
