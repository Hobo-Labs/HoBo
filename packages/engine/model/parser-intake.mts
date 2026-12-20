import "@hobo/economics-calculator/model/check-parser";
import { strictEqual } from "node:assert/strict";
import { parseNetwork } from "@hobo/economics-backend-routing/network";
import { arrayExit } from "@hobo/economics-calculator/model/array-shape";
import { verifyParserContract } from "@hobo/economics-calculator/model/parser";
import { verifySchemas } from "@hobo/economics-calculator/model/schema";
import { parseNetwork as routingNetwork } from "@hobo/economics-routing";
import { verifyNetworkParser } from "@hobo/economics-routing/model/check-parser";

strictEqual(parseNetwork, routingNetwork);
verifyNetworkParser();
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
	arrayExit,
	"(declare-const badNetworkShape Bool)",
	"(declare-const badPricingShape Bool)",
	"(declare-const badNetworkJson Bool)",
	"(declare-const validNetworkSchema Bool)",
	"(declare-const badPricingJson Bool)",
	"(declare-const validPricingSchema Bool)",
	"(define-fun networkParsed () Bool (arrayExit badNetworkShape (networkReturns badNetworkJson validNetworkSchema)))",
	"(define-fun pricingParsed () Bool (arrayExit badPricingShape (pricingReturns badPricingJson validPricingSchema)))",
].join("\n");
