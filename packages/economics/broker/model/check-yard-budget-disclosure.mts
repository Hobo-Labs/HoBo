import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertTlcExited,
	runBoundedTlc,
} from "../../../../scripts/lib/bounded-tlc.ts";

const configured = process.env.HOBO_TLA_TOOLS;
if (!configured) throw new Error("Set HOBO_TLA_TOOLS to tla2tools 1.7.4");
const jar = resolve(configured);
if (
	createHash("sha256").update(readFileSync(jar)).digest("hex") !==
	"936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)
	throw new Error("TLA+ tool digest does not match the pinned release");
const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "YardBudgetDisclosure.tla"), "utf8");
const config = readFileSync(join(root, "YardBudgetDisclosure.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-yard-disclosure-model-"));

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("YardBudgetDisclosure", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedTlc(
		jar,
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
	assertTlcExited(result);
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
	check("YardBudgetDisclosure", model, config);
	const mutations = [
		["IssueBudget ==", String.raw`/\ quote`, "DisclosureMatchesEvidence"],
		["IssueBudget ==", String.raw`/\ policy`, "DisclosureMatchesEvidence"],
		["IssueBudget ==", String.raw`/\ reservation`, "DisclosureMatchesEvidence"],
		["IssueBudget ==", String.raw`/\ ~localProof`, "DisclosureMatchesEvidence"],
		["IssueLocal ==", String.raw`/\ localProof`, "DisclosureMatchesEvidence"],
		["IssueLocal ==", String.raw`/\ ~quote`, "DisclosureMatchesEvidence"],
		["IssueLocal ==", String.raw`/\ ~policy`, "DisclosureMatchesEvidence"],
		["IssueLocal ==", String.raw`/\ ~reservation`, "DisclosureMatchesEvidence"],
	] as const;
	for (const [index, [action, before, invariant]] of mutations.entries()) {
		const issue = model.indexOf(action);
		const target = model.indexOf(before, issue);
		if (
			target < issue ||
			target >
				model.indexOf(
					action === "IssueBudget ==" ? "IssueLocal ==" : "Reject ==",
					issue,
				)
		)
			throw new Error("model mutation target changed");
		const mutated =
			model.slice(0, target) + model.slice(target + before.length);
		check(
			`YardBudgetDisclosureMutation${index}`,
			mutated,
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessBudget",
		"WitnessLocal",
		"WitnessConflictRejected",
	].entries())
		check(
			`YardBudgetDisclosureWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
