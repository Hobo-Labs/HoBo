import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsBatchJobSources.tla"), "utf8");
const config = readFileSync(join(root, "AwsBatchJobSources.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-batch-job-sources-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("AwsBatchJobSources", name));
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
	check("AwsBatchJobSources", model, config);
	check(
		"AwsBatchJobSourcesWitness",
		model,
		`${config}\nINVARIANT WitnessBound\n`,
		"WitnessBound",
	);
	const target = String.raw`/\ phase = "unbound" /\ Exact /\ phase' = "bound"`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	check(
		"AwsBatchJobSourcesMutation",
		model.replace(target, String.raw`/\ phase = "unbound" /\ phase' = "bound"`),
		config,
		"ExactBinding",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
