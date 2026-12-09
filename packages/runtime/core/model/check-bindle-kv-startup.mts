import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleKvStartup.tla"), "utf8");
const config = readFileSync(join(root, "BindleKvStartup.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-kv-startup-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("BindleKvStartup", name));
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
	check("BindleKvStartup", model, config);
	check(
		"BindleKvStartupFenceMutation",
		mutate(
			String.raw`Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = FALSE`,
			String.raw`Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = TRUE`,
		),
		config,
		"FailureFences",
	);
	check(
		"BindleKvStartupUnarmedMutation",
		mutate(
			String.raw`Invoke == /\ start = "pending"`,
			String.raw`Invoke == /\ start \in {"arming", "pending"}`,
		),
		config,
		"NoUnarmedStart",
	);
	let late = mutate(
		String.raw`/\ lateFired' = TRUE`,
		String.raw`/\ lateFired' = TRUE /\ active' = FALSE`,
	);
	const lateUnchanged = String.raw`<<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked>>`;
	if (late.split(lateUnchanged).length !== 2)
		throw new Error("late timer mutation target changed");
	late = late.replace(
		lateUnchanged,
		String.raw`<<start, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked>>`,
	);
	check(
		"BindleKvStartupLateTimerMutation",
		late,
		config,
		"LateTimerPreservesHost",
	);
	check(
		"BindleKvStartupWitnessLateTimer",
		model,
		`${config}\nINVARIANT WitnessLateTimer\n`,
		"WitnessLateTimer",
	);
	check(
		"BindleKvStartupWitnessArmFailure",
		model,
		`${config}\nINVARIANT WitnessArmFailure\n`,
		"WitnessArmFailure",
	);
	check(
		"BindleKvStartupWitnessStarted",
		model,
		`${config}\nINVARIANT WitnessStarted\n`,
		"WitnessStarted",
	);
	check(
		"BindleKvStartupWitnessFailure",
		model,
		`${config}\nINVARIANT WitnessFailure\n`,
		"WitnessFailure",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
