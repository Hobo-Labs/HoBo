import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "SqliteDocumentExecutor.tla"), "utf8");
const config = readFileSync(join(root, "SqliteDocumentExecutor.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-sqlite-document-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("SqliteDocumentExecutor", name),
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
	check("SqliteDocumentExecutor", model, config);
	const cases = [
		[
			String.raw`/\ outcome[c] = "none" /\ ~active[c] /\ authorized`,
			String.raw`/\ outcome[c] = "none" /\ ~active[c]`,
			"EffectRequiresAuthorization",
		],
		[
			String.raw`Cardinality({x \in Calls : slot[x]}) < Limit`,
			String.raw`Cardinality({x \in Calls : slot[x]}) <= Limit`,
			"Bounded",
		],
		[
			String.raw`committed[c] /\ authorized /\ ~expired[c] THEN "ok"`,
			String.raw`committed[c] /\ ~expired[c] THEN "ok"`,
			"DisclosureRequiresCommitAndAuthorization",
		],
		[
			String.raw`/\ outcome' = [outcome EXCEPT ![c] = "unknown"]
              /\ UNCHANGED <<active, slot, committed, authorized, startedAuthorized, disclosedAuthorized,
                             expired, startedInTime, disclosedInTime>>`,
			String.raw`/\ outcome' = [outcome EXCEPT ![c] = "unknown"]
              /\ slot' = [slot EXCEPT ![c] = FALSE]
              /\ UNCHANGED <<active, committed, authorized, startedAuthorized, disclosedAuthorized,
                             expired, startedInTime, disclosedInTime>>`,
			"TimeoutKeepsSlot",
		],
		[
			String.raw`/\ ~active[c] /\ authorized /\ ~expired[c]`,
			String.raw`/\ ~active[c] /\ authorized`,
			"DispatchBeforeDeadline",
		],
		[
			String.raw`committed[c] /\ authorized /\ ~expired[c] THEN "ok"`,
			String.raw`committed[c] /\ authorized THEN "ok"`,
			"DisclosureBeforeDeadline",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`SqliteDocumentMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const [index, invariant] of [
		"WitnessLateCommit",
		"WitnessSuccess",
		"WitnessRevoked",
		"WitnessExpiredBeforeDispatch",
		"WitnessExpiredWrite",
	].entries())
		check(
			`SqliteDocumentWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
