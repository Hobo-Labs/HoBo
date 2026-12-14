import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsHttpJobBinding.tla"), "utf8");
const config = readFileSync(join(root, "AwsHttpJobBinding.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-http-job-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("AwsHttpJobBinding", name));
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
	check("AwsHttpJobBinding", model, config);
	for (const witness of ["WitnessAccepted", "WitnessUnknown"])
		check(
			`AwsHttpJobBinding${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const target = String.raw`/\ state = "idle" /\ queue = "mapped" /\ definition = "mapped" /\ authorized /\ active`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	for (const [index, replacement] of [
		String.raw`/\ state = "idle" /\ definition = "mapped" /\ authorized /\ active`,
		String.raw`/\ state = "idle" /\ queue = "mapped" /\ authorized /\ active`,
	].entries())
		check(
			`AwsHttpJobMutation${index}`,
			model.replace(target, replacement),
			config,
			"ExactBoundDispatch",
		);
	const response = String.raw`/\ state = "pending" /\ queue = "mapped" /\ definition = "mapped" /\ authorized /\ active`;
	if (model.split(response).length !== 2)
		throw new Error("response mutation target changed");
	check(
		"AwsHttpJobResponseMutation",
		model.replace(response, String.raw`/\ state = "pending"`),
		config,
		"NoDisclosureAfterRevocation",
	);
	for (const [index, replacement] of [
		String.raw`/\ state = "pending" /\ definition = "mapped" /\ authorized /\ active`,
		String.raw`/\ state = "pending" /\ queue = "mapped" /\ authorized /\ active`,
	].entries())
		check(
			`AwsHttpJobResponseIdentityMutation${index}`,
			model.replace(response, replacement),
			config,
			"NoDisclosureAfterRevocation",
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
