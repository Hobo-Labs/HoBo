import { fileURLToPath } from "node:url";
import {
	controlledVitestMutants,
	occurrences,
	replaceEvery,
} from "../../../../scripts/checks/mutation-harness.mts";

const repo =
	process.env.BROKER_REQUEST_VERIFY_REPO ??
	fileURLToPath(new URL("../../../..", import.meta.url));

const cases: readonly (readonly [string, string, string, string])[] =
	[
	["estimate", "\tif (\n\t\t!isJsonNumber(raw.spendEstimateUsd) ||\n\t\t!Number.isFinite(raw.spendEstimateUsd) ||\n\t\traw.spendEstimateUsd < 0\n\t)\n\t\tthrow new TypeError(\n\t\t\t\"spendEstimateUsd must be present, finite, and nonnegative\",\n\t\t);\n", "", "requires a finite, nonnegative explicit estimate"],
	["selection", "\tthrow new TypeError(\n\t\t\"selectionMode must be exact, compatible, or compatible-or-generate\",\n\t);", "\treturn \"compatible\";", "rejects unrecognized explicit Yard and Camp"],
	["yard", "\tvalidateRequestedYardLayout(yardRaw.requestedLayout);", "", "refuses malformed residency before"],
	["yard-id", "\tif (\n\t\tyardRaw.requestedYardId !== undefined &&\n\t\t(!isJsonString(yardRaw.requestedYardId) || !yardRaw.requestedYardId.trim())\n\t)\n\t\tthrow new TypeError(\"requestedYardId must be a nonempty string\");\n", "", "rejects malformed label maps and nested Camp declarations"],
	["bindle-lists", "\tvalidateConstraintLists(\n\t\treqs,\n\t\t[\"require\", \"prefer\", \"runtimes\"],\n\t\t\"bindleRequirements\",\n\t);\n", "", "refuses malformed constraints instead"],
	["bindle-labels", "\tvalidateConstraintLabels(reqs.labels, \"bindleRequirements.labels\");", "", "rejects malformed label maps and nested Camp declarations"],
	["camp", "\t\tvalidateRequestedCampLayout(raw.camp.layout, \"camp.layout\");", "", "refuses malformed constraints instead"]
];

await controlledVitestMutants({
	repo,
	prefix: "hobo-request-mutants-",
	source: "packages/economics/broker",
	scratchName: "broker",
	config: fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url)),
	cases: cases.map(([name, before, after, pattern]) => ({
		name,
		file: "src/yard-placement/deploy.ts",
		test: "test/yard-request-validation.test.ts",
		pattern,
		early: true,
		mutate: (original) => {
			if (occurrences(original, before) !== 1)
				throw new Error(`${name}: expected exactly one source match`);
			return replaceEvery(original, before, after);
		},
	})),
});
