import { arrayExit } from "../../internal/economics/calculator/model/array-shape.mts";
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
	arrayExit,
	contract("routing", "Network", "networkReturns"),
	contract("calculator", "ComparisonRequest", "pricingReturns"),
	"(declare-const badNetworkShape Bool)",
	"(declare-const badNetworkJson Bool)",
	"(declare-const validNetworkSchema Bool)",
	"(declare-const badPricingShape Bool)",
	"(declare-const badPricingJson Bool)",
	"(declare-const validPricingSchema Bool)",
	"(define-fun networkParsed () Bool (arrayExit badNetworkShape (networkReturns badNetworkJson validNetworkSchema)))",
	"(define-fun pricingParsed () Bool (arrayExit badPricingShape (pricingReturns badPricingJson validPricingSchema)))",
].join("\n");
