import "./array-shape.mts";
import { readFileSync } from "node:fs";
import { identifierPattern } from "./language.mts";
import { verifyModules } from "./modules.mts";
import { verifyParser } from "./parser.mts";
import { verifySchemas } from "./schema.mts";

const placement = /^#PlacementComparison:/m.test(
	readFileSync(
		new URL("../data-models/calculator.cue", import.meta.url),
		"utf8",
	),
);
const generated = verifyParser(
	new URL("../dist/_generated/cue/", import.meta.url),
	[
		"CommercialRequest",
		"ComparisonRequest",
		"Amount",
		...(placement ? ["PlacementComparison", "PlacementTerms"] : []),
	],
);
verifySchemas(
	new URL("../dist/_generated/cue/", import.meta.url),
	"calculator.cue",
);
verifyModules(
	new URL("../", import.meta.url),
	generated,
	`
${placement ? 'export { parsePlacementComparison, } from "./_generated/cue/data_models/parse.js";' : ""}
export * from "./allocation.js";
export { optimizeCommercialPlan } from "./commercial.js";
export * from "./compare.js";
export { searchConfigurations, } from "./configuration-search.js";
export * from "./decimal.js";
export { journalEntries } from "./journal-log.js";
export { parseCommercialRequest, parseComparisonRequest, withJsonArrays, } from "./manifest.js";
export { isBillingDay, utcBillingMonth } from "./month.js";
${placement ? 'export { comparePlacementCosts, } from "./placement-costs.js";' : ""}
export { bandCost, packageCost } from "./rates.js";
export * from "./settlement.js";
`,
);
for (const pattern of [
	"^[a-z0-9][a-z0-9_-]{0,62}$",
	"^[a-f0-9]{64}$",
	"^[a-f0-9]{128}$",
])
	identifierPattern(pattern);
