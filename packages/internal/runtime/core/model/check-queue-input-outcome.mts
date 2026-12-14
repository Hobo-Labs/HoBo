import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueInputOutcome.tla"), "utf8");
const config = readFileSync(join(root, "QueueInputOutcome.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-object-wit-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("QueueInputOutcome", name));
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
	check("QueueInputOutcome", model, config);
	check(
		"QueueInputFalseRejectionMutation",
		mutate('result\' = "unknown"', 'result\' = "invalid-request"'),
		config,
		"NoFalseInvalid",
	);
	check(
		"QueueInputWitnessInvalid",
		model,
		`${config}\nINVARIANT WitnessInvalid\n`,
		"WitnessInvalid",
	);
	check(
		"QueueInputWitnessUnknown",
		model,
		`${config}\nINVARIANT WitnessUnknownCommitted\n`,
		"WitnessUnknownCommitted",
	);
	check(
		"QueueInputOutcomeWitnessPriorCommit",
		model,
		`${config}\nINVARIANT WitnessInvalidAfterPriorCommit\n`,
		"WitnessInvalidAfterPriorCommit",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
