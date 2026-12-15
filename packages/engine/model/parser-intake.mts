import { strictEqual } from "node:assert/strict";
import { parseNetwork } from "@hobo/economics-backend-routing/network";
import { parseComparisonRequest } from "@hobo/economics-calculator";
import { parseComparisonRequest as generatedPricing } from "../../internal/economics/calculator/dist/_generated/cue/data_models/parse.js";
import { verifyParserContract } from "../../internal/economics/calculator/model/parser.mts";
import { verifySchemas } from "../../internal/economics/calculator/model/schema.mts";
import { parseNetwork as generatedNetwork } from "../../internal/economics/routing/dist/_generated/cue/data_models/parse.js";

strictEqual(parseNetwork, generatedNetwork);
strictEqual(parseComparisonRequest, generatedPricing);
function contract(pkg: "routing" | "calculator", name: string, entry: string) {
	const root = new URL(
		`../../internal/economics/${pkg}/dist/_generated/cue/`,
		import.meta.url,
	);
	const { acceptance } = verifyParserContract(root, [name]);
	verifySchemas(root, pkg + ".cue");
	return acceptance.replace("parserReturns", entry);
}
export const intakeParsers = [
	contract("routing", "Network", "networkReturns"),
	contract("calculator", "ComparisonRequest", "pricingReturns"),
	"(declare-const badNetworkJson Bool)",
	"(declare-const validNetworkSchema Bool)",
	"(declare-const badPricingJson Bool)",
	"(declare-const validPricingSchema Bool)",
	"(define-fun networkParsed () Bool (networkReturns badNetworkJson validNetworkSchema))",
	"(define-fun pricingParsed () Bool (pricingReturns badPricingJson validPricingSchema))",
].join("\n");
