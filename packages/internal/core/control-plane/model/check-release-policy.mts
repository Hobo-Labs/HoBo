import { strict as assert } from "node:assert";
import { solveSmt } from "@hobo/model-check/smt";

export function proveReleasePolicy(
	source: string,
	mutations: readonly [string, string, number][],
) {
	const run = (model: string) =>
		solveSmt(undefined, {
			input: model,
			encoding: "utf8",
			timeout: 30000,
		})
			.trim()
			.split(/\s+/u);
	assert.deepEqual(run(source), ["sat", "unsat", "unsat", "unsat", "sat"]);
	for (const [required, replacement, violation] of mutations) {
		assert.equal(source.split(required).length, 2);
		assert.equal(run(source.replace(required, replacement))[violation], "sat");
	}
}
