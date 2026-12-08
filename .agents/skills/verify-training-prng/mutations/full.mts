import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"seed-integer",
		"!Number.isInteger(seed) || ",
		""
	],
	[
		"seed-min",
		"seed < 0 || ",
		""
	],
	[
		"seed-max",
		"seed > 0xffff_ffff",
		"false"
	],
	[
		"bound-integer",
		"!Number.isSafeInteger(bound) || ",
		""
	],
	[
		"bound-min",
		"bound < 1",
		"false"
	],
	[
		"consume-invalid",
		"if (!Number.isSafeInteger(bound) || bound < 1) {\n\t\t\t\tthrow new RangeError(\"bound must be a positive safe integer\");\n\t\t\t}\n\t\t\treturn Math.floor(next() * bound);",
		"const draw = next();\n\t\t\tif (!Number.isSafeInteger(bound) || bound < 1) {\n\t\t\t\tthrow new RangeError(\"bound must be a positive safe integer\");\n\t\t\t}\n\t\t\treturn Math.floor(draw * bound);"
	],
	[
		"state-step",
		"state = (state + 0x9e3779b9) >>> 0;",
		"state = state >>> 0;"
	],
	[
		"mix",
		"Math.imul(z ^ (z >>> 16), 0x21f0aaad)",
		"z"
	],
	[
		"scale",
		"/ 0x1_0000_0000",
		"/ 0xffff_ffff"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-training-prng",
	prefix: "hobo-training-prng-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		TRAINING_PRNG_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/training/core", "training", "src/prng.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/prng-contract.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("TRAINING_PRNG_MUTATION_WORKERS", 2),
});
