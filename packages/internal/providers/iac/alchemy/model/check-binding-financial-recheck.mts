import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindingFinancialRecheck.tla"), "utf8");
const config = readFileSync(join(root, "BindingFinancialRecheck.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-binding-recheck-"));
function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("BindingFinancialRecheck", name),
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
	check("BindingFinancialRecheck", model, config);
	const mutations = [
		["IF coverageValid", "IF TRUE", "SafeStart"],
		[
			"THEN priceComplete ELSE unpricedAllowed",
			"THEN TRUE ELSE unpricedAllowed",
			"SafeStart",
		],
		[
			"THEN priceComplete ELSE unpricedAllowed",
			"THEN priceComplete ELSE TRUE",
			"SafeStart",
		],
		["phase' = IF authorityLive THEN", "phase' = IF TRUE THEN", "SafeStart"],
		["IF stateStable THEN", "IF TRUE THEN", "SafeStart"],
		["IF planMatches", "IF TRUE", "SafeStart"],
		["subjectMatches THEN", "TRUE THEN", "SafeStart"],
		['ELSE {"held"}', 'ELSE {"complete"}', "CompletedWithAuthority"],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`BindingFinancialRecheckMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"MissingPriceWitness",
		"UnpricedWitness",
		"ChangedPlanWitness",
		"ChangedSubjectWitness",
		"UncertainWitness",
		"RevokedWitness",
	])
		check(
			`BindingFinancialRecheck${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
