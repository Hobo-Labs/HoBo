import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "SchedulerReservation.tla"), "utf8");
const config = readFileSync(join(root, "SchedulerReservation.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-scheduler-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("SchedulerReservation", name));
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
	check("SchedulerReservation", model, config);
	const mutations = [
		[
			String.raw`/\ attempts < 2
              /\ attempts = 0`,
			String.raw`/\ attempts < 2
              /\ TRUE`,
			"AtMostOneAttempt",
		],
		[String.raw`/\ origin = "ours"`, String.raw`/\ TRUE`, "NoFalseSuccess"],
		[
			"ELSE IF reservation = spec[r]",
			"ELSE IF reservation # spec[r]",
			"NoFalseConflict",
		],
	];
	for (const [index, [from, to, invariant]] of mutations.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`SchedulerReservationMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessLostCommit",
		"WitnessConflict",
		"WitnessCrossKindConflict",
		"WitnessReplay",
		"WitnessForeign",
	]) {
		check(
			`SchedulerReservation${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
