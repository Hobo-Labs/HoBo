import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { forOracles } from "../ci/oracle-typescript.mts";

const dispatcher = createRequire(
	join(
		import.meta.dirname,
		"../../packages/internal/economics/dispatcher/package.json",
	),
);
const compiler = createRequire(
	dispatcher.resolve("@tanstack/oracles/package.json"),
)("typescript-for-tanstack-oracles");

const NAME = "/virtual/limit.ts";
const file = compiler.createSourceFile(
	NAME,
	"function within(limit: number) { return limit; }",
	compiler.ScriptTarget.Latest,
	true,
);
const [declared] = file.statements[0].parameters;
const used = file.statements[0].body.statements[0].expression;
const host = {
	getSourceFile: (name: string) => (name === NAME ? file : undefined),
};
const options = { noLib: true, noResolve: true, noEmit: true };

test("the oracle checker resolves a name in the caller's own parse to its declaration there", () => {
	const { createProgram } = forOracles(compiler);
	const symbol = createProgram([NAME], options, host)
		.getTypeChecker()
		.getSymbolAtLocation(used);
	assert.equal(symbol?.valueDeclaration, declared);
	assert.deepEqual(symbol?.declarations, [declared]);
});

test("the oracle checker refuses a caller's parse whose text is not the program's", () => {
	const { createProgram } = forOracles(compiler);
	const checker = createProgram([NAME], options, host).getTypeChecker();
	const edited = compiler.createSourceFile(
		NAME,
		"function within(cap: number) { return cap; }",
		compiler.ScriptTarget.Latest,
		true,
	);
	assert.throws(
		() =>
			checker.getSymbolAtLocation(
				edited.statements[0].body.statements[0].expression,
			),
		/differs between the caller and the program/,
	);
});
