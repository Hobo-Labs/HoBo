import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsJobDependency.tla"), "utf8");
const config = readFileSync(join(root, "AwsJobDependency.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-job-dependency-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("AwsJobDependency", name));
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
	check("AwsJobDependency", model, config);
	for (const witness of ["WitnessCompleted", "WitnessUnknown"])
		check(
			`AwsJobDependency${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	for (const [target, replacement, invariant, name] of [
		[
			String.raw`/\ phase = "idle" /\ identity = "mapped" /\ authorized /\ roleValid /\ active`,
			String.raw`/\ phase = "idle" /\ authorized /\ roleValid /\ active`,
			"ExactDispatch",
			"Dispatch",
		],
		[
			String.raw`/\ phase = "idle" /\ identity = "mapped" /\ authorized /\ roleValid /\ active`,
			String.raw`/\ phase = "idle" /\ identity = "mapped" /\ authorized /\ active`,
			"ExactDispatch",
			"Role",
		],
		[
			String.raw`/\ phase = "pending" /\ identity = "mapped" /\ authorized /\ active`,
			String.raw`/\ phase = "pending" /\ authorized /\ active`,
			"NoStaleDisclosure",
			"Identity",
		],
		[
			String.raw`/\ phase = "pending" /\ identity = "mapped" /\ authorized /\ active`,
			String.raw`/\ phase = "pending" /\ identity = "mapped"`,
			"NoStaleDisclosure",
			"Authorization",
		],
	] as const) {
		if (model.split(target).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`AwsJobDependency${name}Mutation`,
			model.replace(target, replacement),
			config,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
