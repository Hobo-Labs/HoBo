import "../../calculator/model/array-shape.mts";
import { throws } from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { repoPath } from "@hobo/repo-root";
import { verifyModules } from "../../calculator/model/modules.mts";
import { verifyParser } from "../../calculator/model/parser.mts";
import { verifySchemas } from "../../calculator/model/schema.mts";
import { bind, parse, read } from "./syntax.mts";

let verified = false;
export function verifyNetworkParser() {
	if (verified) return;
	const wrapper = read("../dist/manifest.js");
	const expected =
		parse(`import { withJsonArrays } from "@hobo/economics-calculator";
import { parseNetwork as network } from "./_generated/cue/data_models/parse.js";
export const parseNetwork = withJsonArrays(network);`);
	const match = (body: string) => bind(expected, parse(body), new Map());
	match(wrapper);
	throws(() => match(wrapper.replace("withJsonArrays(network)", "network")), {
		name: "AssertionError",
	});
	const generated = verifyParser(
		new URL("../dist/_generated/cue/", import.meta.url),
		["Network"],
	);
	verifySchemas(
		new URL("../dist/_generated/cue/", import.meta.url),
		"routing.cue",
	);
	verifyModules(
		new URL("../", import.meta.url),
		generated,
		`
export { parseNetwork } from "./manifest.js";
export { pathsBetween, quoteNetwork } from "./network.js";
export { simulate, summarize } from "./simulation.js";
export { route } from "./solver.js";
`,
		{
			"@hobo/core/cue": new URL(
				"../node_modules/@hobo/core/dist/cue.js",
				import.meta.url,
			),
			"@hobo/core/order": pathToFileURL(
				repoPath(import.meta.url, "packages/internal/core/kernel"),
			),
			"@hobo/economics-calculator": pathToFileURL(
				repoPath(import.meta.url, "packages/internal/economics/calculator"),
			),
		},
	);

	verified = true;
}
