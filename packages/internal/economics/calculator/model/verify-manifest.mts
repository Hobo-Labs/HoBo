import { readFileSync } from "node:fs";
import {
	parseCommercialRequest,
	parseComparisonRequest,
} from "../dist/index.js";
import { verifyCommercial } from "./verify-commercial.mts";
import { verifyComparison } from "./verify-comparison.mts";

const [kind, ...paths] = process.argv.slice(2);
if (!paths.length || (kind !== "commercial" && kind !== "comparison"))
	throw new Error(
		"Usage: node model/verify-manifest.mts commercial|comparison request.json ...",
	);
for (const path of paths) {
	const text = readFileSync(path, "utf8");
	const checks =
		kind === "commercial"
			? verifyCommercial(parseCommercialRequest(JSON.parse(text)))
			: verifyComparison(parseComparisonRequest(JSON.parse(text)));
	console.log(path, checks, "solver obligations passed");
}
