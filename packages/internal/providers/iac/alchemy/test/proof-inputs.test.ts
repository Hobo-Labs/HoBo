import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { proofLock } from "../model/diagnostic-inputs.mts";
import { solver } from "../model/fresh-solver.mts";
import { components } from "../model/proof-components.mts";

const lock = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      compiler: 1

  packages/model:
    dependencies:
      domain: 1

  packages/app:
    devDependencies:
      driver: 2

packages:

  domain@1:
    resolution: {integrity: abc}

snapshots:

  domain@1: {}
`;
const projected = (text: string) =>
	proofLock(text, new Set([".", "packages/model"]));
it("ignores only unrelated workspace importer changes", () => {
	expect(projected(lock)).toEqual(
		projected(lock.replace("driver: 2", "driver: 3")),
	);
	for (const entry of [
		"compiler: 1",
		"domain: 1",
		"integrity: abc",
		"domain@1: {}",
		"lockfileVersion",
	]) {
		expect(projected(lock)).not.toEqual(
			projected(lock.replace(entry, `${entry}x`)),
		);
	}
});
it("retains the whole lock when the selected importer or layout cannot be verified", () => {
	for (const text of [
		lock.replace("packages/model", "packages/missing"),
		lock.replace("packages/app", "packages/model"),
		lock.replace("packages:", "other:"),
	]) {
		expect(projected(text)).toEqual(text);
	}
});

const declarations = ["x", "y", "z", "a"].map(
	(name) => `(declare-const |${name}| Int)`,
);
it("keeps transitively connected assertions together and preserves all read positions", () => {
	const assertions = ["(> |x| 0)", "(= |z| 2)", "(= |x| |y|)", "(= |y| |z|)"];
	const parts = components({
		declarations,
		assertions,
		values: ["|a|", "|x|", "|a|", "|z|"],
	});
	expect(parts).toHaveLength(2);
	const joined = parts?.find((p) => p.names.includes("|x|"));
	expect(joined?.assertions.sort()).toEqual(assertions.sort());
	expect(joined?.indexes).toEqual([1, 3]);
	expect(parts?.find((p) => p.names.includes("|a|"))?.indexes).toEqual([0, 2]);
});
it("retains ground contradictions and connects applications through shared functions", () => {
	const parts = components({
		declarations: [...declarations, "(declare-fun |f| (Int) Int)"],
		assertions: [
			"false",
			'(= "|x|""|" "|y|")',
			"(= (|f| |x|) 1)",
			"(= (|f| |y|) 2)",
		],
		values: [],
	});
	expect(parts).toHaveLength(2);
	expect(parts?.[0]?.assertions).toEqual(["false", '(= "|x|""|" "|y|")']);
	expect(parts?.[1]?.names.sort()).toEqual(["|f|", "|x|", "|y|"]);
});
it("leaves unsupported terms and unresolved symbols with the original solver", () => {
	for (const assertion of [
		"(= |other| 1)",
		"(= x 1)",
		"(= (div |x| 0) 1)",
		"(and true",
		"(= |x| 2))",
		"(unknown |x|)",
	]) {
		expect(
			components({ declarations, assertions: [assertion], values: [] }),
		).toBeUndefined();
	}
	expect(
		components({ declarations, assertions: [], values: ["|unknown|"] }),
	).toBeUndefined();
});

it("preserves exact model reads and only supplies a repository witness for free strings", async () => {
	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const { check } = yield* solver;
				const call = "(|cost| (+ |x| 1))";
				const reads = {
					declarations: [
						"(declare-const |x| Int)",
						"(declare-fun |cost| (Int) Int)",
					],
					assertions: ["(= |x| 2)", "(= (|cost| 3) 9)"],
					values: [call, "|x|", call],
				};
				expect(yield* check(reads)).toMatchObject({
					_tag: "Sat",
					values: [9, 2, 9],
					fractions: [
						{ numerator: 9n, denominator: 1n },
						{ numerator: 2n, denominator: 1n },
						{ numerator: 9n, denominator: 1n },
					],
				});
				expect(
					yield* check({
						...reads,
						assertions: [...reads.assertions, "(= (|cost| 3) 10)"],
					}),
				).toEqual({ _tag: "Unsat" });
				const slug = "|state.context.repository|";
				const repo = {
					declarations: [`(declare-const ${slug} String)`],
					values: [slug],
				};
				expect(yield* check({ ...repo, assertions: [] })).toMatchObject({
					_tag: "Sat",
					values: ["owner/repo"],
				});
				const empty = `(= ${slug} "")`;
				expect(yield* check({ ...repo, assertions: [empty] })).toMatchObject({
					_tag: "Sat",
					values: [""],
				});
				expect(
					yield* check({
						...repo,
						assertions: [empty, `(= ${slug} "other/repo")`],
					}),
				).toEqual({ _tag: "Unsat" });

				const query = {
					declarations,
					assertions: ["(= |x| 3)", "(= |z| 4)"],
					values: ["|z|", "|x|", "|z|"],
				};
				const result = yield* check(query);
				expect(result).toMatchObject({
					_tag: "Sat",
					values: [4, 3, 4],
					fractions: [
						{ numerator: 4n, denominator: 1n },
						{ numerator: 3n, denominator: 1n },
						{ numerator: 4n, denominator: 1n },
					],
				});
				for (const contradiction of ["false", "(= |x| |z|)", "(= |x| 1)"]) {
					expect(
						yield* check({
							...query,
							assertions: [...query.assertions, contradiction],
						}),
					).toEqual({ _tag: "Unsat" });
				}
				expect(
					yield* check({ ...query, assertions: ["(= |x| 1)", "(= |z| 3)"] }),
				).toMatchObject({ _tag: "Sat", values: [3, 1, 3] });
			}),
		),
	);
});
