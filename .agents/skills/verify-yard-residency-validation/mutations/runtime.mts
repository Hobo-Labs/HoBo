import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	pythonRepr,
	replaceEvery,
	replaceOnce,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_RESIDENCY_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));

const check = "\t\tconst jurisdiction = parseYardResidencyTag(entry);";
const cases: readonly (readonly [string, string, string, string, string, string])[] =
	[
	["matching", "src/yard-placement/matching.ts", check, "\t\tif (yard.layout.residency.includes(entry)) return undefined;\n" + check, "test/yard-residency-validation.test.ts", "rejects invalid atlantis even if"],
	["request", "src/yard-placement/deploy.ts", "\t\t\t\tparseYardResidencyTag(entry);", "\t\t\t\t/* omit preflight */", "test/yard-residency-validation.test.ts", "refuses invalid atlantis before preparing a quote"],
	["planner", "src/yard-placement/generation.ts", "if (!hasValidYardResidency(options.requestedLayout))", "if (false && !hasValidYardResidency(options.requestedLayout))", "test/yard-generation-residency.test.ts", "refuses to plan an invalid tag atlantis"],
	["saga", "src/yard-placement/generation.ts", "if (!hasValidYardResidency(plan.requestedLayout))", "if (false && !hasValidYardResidency(plan.requestedLayout))", "test/yard-generation-residency.test.ts", "does not call a connector for a self-consistent invalid plan"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-residency-mutant-",
	source: "packages/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	cases: cases.map(([name, file, before, after, test, pattern]) => ({
		name,
		file,
		test,
		pattern,
		early: true,
		mutate: (original) => {
			if (occurrences(original, before) !== 1)
				throw new Error(`${name}: expected exactly one source location`);
			return replaceEvery(original, before, after);
		},
	})),
});
