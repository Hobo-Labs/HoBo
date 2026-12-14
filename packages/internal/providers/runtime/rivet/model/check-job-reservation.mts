import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "JobReservation.tla"), "utf8");
const config = readFileSync(join(root, "JobReservation.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-job-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("JobReservation", name));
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
	check("JobReservation", model, config);
	const cases = [
		[
			String.raw`/\ attempts < 2
               /\ attempts = 0`,
			String.raw`/\ attempts < 2
               /\ TRUE`,
			"AtMostOneDispatch",
		],
		[
			String.raw`/\ native /\ ~receipt`,
			String.raw`/\ ~receipt`,
			"ReceiptMeansAccepted",
		],
		[
			String.raw`/\ receipt
             /\ phase'`,
			String.raw`/\ TRUE
             /\ phase'`,
			"NoFalseSuccess",
		],
		[
			"ELSE IF reservation = payload[r]",
			"ELSE IF reservation # payload[r]",
			"NoFalseConflict",
		],
	];
	for (const [index, [from, to, invariant]] of cases.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`JobReservationMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessLostAccepted",
		"WitnessRecovered",
		"WitnessConflict",
		"WitnessReplay",
	])
		check(
			`JobReservation${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
