import "../../calculator/model/array-shape.mts";
import { throws } from "node:assert/strict";
import { verifyModules } from "../../calculator/model/modules.mts";
import { verifyParser } from "../../calculator/model/parser.mts";
import { verifySchemas } from "../../calculator/model/schema.mts";
import { bind, parse, read } from "./syntax.mts";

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
		"@hobo/economics-calculator": new URL("../../calculator/", import.meta.url),
	},
);
