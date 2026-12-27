import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	occurrences,
	replaceOnce,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"skip-add-validation",
		"Object.freeze(checkedVerbs(verbs))",
		"Object.freeze([...verbs])"
	],
	[
		"skip-attenuation-validation",
		"const ownedKeep = checkedVerbs(keep);",
		"const ownedKeep = [...keep];"
	],
	[
		"retain-caller-array",
		"const owned = [...verbs];",
		"const owned = verbs;"
	],
	[
		"incorrect-event",
		"verbs: ownedVerbs.join(\",\"),",
		"verbs: \"read\","
	],
	[
		"widen-attenuation",
		"ownedKeep.filter((verb) => allowed.has(verb))",
		"ownedKeep"
	],
	[
		"late-add-validation",
		"const ownedVerbs = Object.freeze(checkedVerbs(verbs));",
		""
	],
	[
		"late-attenuation-validation",
		"const ownedKeep = checkedVerbs(keep);",
		""
	],
	[
		"skip-array-check",
		"if (!Array.isArray(verbs)) throw new TypeError(\"invalid capability verb\");",
		""
	]
];

function special(name: string, mutated: string): string {
	let changed = mutated;
	if (name === "late-add-validation") {
		const site = "this.#advanceClock();\n\t\tthis.#capabilities.set(capabilityId, {";
		if (occurrences(changed, site) !== 1)
			throw new Error(`${name}: missing insertion site`);
		changed = replaceOnce(
			changed,
			site,
			"this.#advanceClock();\n\t\tconst ownedVerbs = Object.freeze(checkedVerbs(verbs));\n\t\tthis.#capabilities.set(capabilityId, {",
		);
	}
	if (name === "late-attenuation-validation") {
		const site = "this.#advanceClock();\n\t\tconst allowed = new Set(cap.verbs);";
		if (occurrences(changed, site) !== 1)
			throw new Error(`${name}: missing insertion site`);
		changed = replaceOnce(
			changed,
			site,
			"this.#advanceClock();\n\t\tconst ownedKeep = checkedVerbs(keep);\n\t\tconst allowed = new Set(cap.verbs);",
		);
	}
	return changed;
}

await fullSkillMutants({
	skill: ".agents/skills/verify-fuzz-capability-input",
	prefix: "hobo-fuzz-capability-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		FUZZ_CAPABILITY_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "tools/fuzz", "fuzz", "src/model.ts", (original) =>
			special(name, replaceUnique(original, name, before, after)),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/property/model-replay.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("FUZZ_CAPABILITY_MUTATION_WORKERS", 2),
});
