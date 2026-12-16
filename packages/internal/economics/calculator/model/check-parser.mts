import { verifyModules } from "./modules.mts";
import { verifyParser } from "./parser.mts";
import { verifySchemas } from "./schema.mts";

const generated = verifyParser(
	new URL("../dist/_generated/cue/", import.meta.url),
	[
		"CommercialRequest",
		"ComparisonRequest",
		"PlacementComparison",
		"PlacementTerms",
		"Amount",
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
export { parseCommercialRequest, parseComparisonRequest, parsePlacementComparison, } from "./_generated/cue/data_models/parse.js";
export * from "./allocation.js";
export { optimizeCommercialPlan } from "./commercial.js";
export * from "./compare.js";
export { searchConfigurations, } from "./configuration-search.js";
export * from "./decimal.js";
export { comparePlacementCosts, } from "./placement-costs.js";
export { bandCost, packageCost } from "./rates.js";
export * from "./settlement.js";
`,
);
