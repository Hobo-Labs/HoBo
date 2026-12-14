import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CloudflareScheduleBinding.tla"), "utf8");
const config = readFileSync(
	join(root, "CloudflareScheduleBinding.cfg"),
	"utf8",
);
const scratch = mkdtempSync(join(tmpdir(), "hobo-schedule-binding-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("CloudflareScheduleBinding", name),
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
	check("CloudflareScheduleBinding", model, config);
	const suffix = "\n       /\\ mapped' = TRUE";
	const original =
		String.raw`/\ approved /\ sourceAfter /\ targetAfter /\ cronAfter` + suffix;
	if (model.split(original).length !== 2)
		throw new Error("model mutation target changed");
	const alternatives = [
		String.raw`/\ TRUE /\ sourceAfter /\ targetAfter /\ cronAfter`,
		String.raw`/\ approved /\ TRUE /\ targetAfter /\ cronAfter`,
		String.raw`/\ approved /\ sourceAfter /\ TRUE /\ cronAfter`,
		String.raw`/\ approved /\ sourceAfter /\ targetAfter /\ TRUE`,
	];
	for (const [index, replacement] of alternatives.entries())
		check(
			`CloudflareScheduleMutation${index}`,
			model.replace(original, replacement + suffix),
			config,
			"MappingVerified",
		);
	const before = String.raw`/\ ~mapped /\ sourceBefore /\ targetBefore /\ cronBefore`;
	if (model.split(before).length !== 2)
		throw new Error("model precheck target changed");
	const precheckMutations = [
		String.raw`/\ ~mapped /\ TRUE /\ targetBefore /\ cronBefore`,
		String.raw`/\ ~mapped /\ sourceBefore /\ TRUE /\ cronBefore`,
		String.raw`/\ ~mapped /\ sourceBefore /\ targetBefore /\ TRUE`,
	];
	for (const [index, replacement] of precheckMutations.entries())
		check(
			`CloudflareSchedulePrecheckMutation${index}`,
			model.replace(before, replacement),
			config,
			"MappingVerified",
		);
	check(
		"CloudflareScheduleWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
