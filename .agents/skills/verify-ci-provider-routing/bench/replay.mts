import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	pinnedZ3,
	runProofs,
	verdict,
} from "../../../../scripts/checks/z3-proof.mts";
import { obligations } from "../proof/obligations.mts";

const engine = await pinnedZ3();
const transcript: string[] = [];
const answers: string[] = [];
try {
	const results = await runProofs(
		obligations,
		{},
		{
			async run(command) {
				const output = await engine.run(command);
				transcript.push(command);
				if (command.includes("(check-sat-using default)"))
					answers.push(output.trim());
				return output;
			},
			close() {
				engine.close();
			},
		},
	);
	for (const [index, obligation] of obligations.entries()) {
		const result = results[index];
		assert.ok(result && verdict(obligation, result), obligation.label);
	}
} finally {
	engine.close();
}
assert.ok(answers.length > 0);
const dir = mkdtempSync(join(tmpdir(), "ci-routing-replay-"));
const original = [...transcript, "(exit)", ""].join("\n");
writeFileSync(join(dir, "z3.smt2"), original);
writeFileSync(
	join(dir, "common.smt2"),
	[
		"(set-option :produce-models true)",
		"(set-logic QF_LIA)",
		original.replaceAll("(check-sat-using default)", "(check-sat)"),
	].join("\n"),
);
writeFileSync(join(dir, "expected"), answers.join("\n") + "\n");
console.log(dir);
