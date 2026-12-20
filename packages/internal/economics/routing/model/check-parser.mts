import "@hobo/economics-calculator/model/array-shape";
import { throws } from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { verifyModules } from "@hobo/economics-calculator/model/modules";
import { verifyParser } from "@hobo/economics-calculator/model/parser";
import { verifySchemas } from "@hobo/economics-calculator/model/schema";
import { repoPath } from "@hobo/repo-root";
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
			"@hobo/core/order": new URL(
				"../node_modules/@hobo/core/dist/",
				import.meta.url,
			),
			"@hobo/economics-calculator": pathToFileURL(
				repoPath(import.meta.url, "packages/internal/economics/calculator"),
			),
		},
	);

	verified = true;
}
