import "../../internal/economics/calculator/model/check-parser.mts";
import "../../internal/economics/routing/model/check-parser.mts";
import { strictEqual } from "node:assert/strict";
import { parseNetwork } from "@hobo/economics-backend-routing/network";
import { parseComparisonRequest } from "@hobo/economics-calculator";
import { parseComparisonRequest as verifiedPricing } from "../../internal/economics/calculator/dist/index.js";
import { verifyParserContract } from "../../internal/economics/calculator/model/parser.mts";
import { parseNetwork as verifiedNetwork } from "../../internal/economics/routing/dist/index.js";

strictEqual(parseNetwork, verifiedNetwork);
strictEqual(parseComparisonRequest, verifiedPricing);
function contract(pkg: "routing" | "calculator", name: string, entry: string) {
	const root = new URL(
		`../../internal/economics/${pkg}/dist/_generated/cue/`,
		import.meta.url,
	);
	const { acceptance } = verifyParserContract(root, [name]);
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
