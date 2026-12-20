import "@hobo/economics-calculator/model/array-shape";
import { ok, throws } from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { verifyModules } from "@hobo/economics-calculator/model/modules";
import { verifyParser } from "@hobo/economics-calculator/model/parser";
import { verifySchemas } from "@hobo/economics-calculator/model/schema";
import { repoPath } from "@hobo/repo-root";
import ts from "typescript";
import { bind, parse, read } from "./syntax.mts";

const compiledManifestSource = read("../dist/manifest.js");

function verifyClock() {
	const source = read("../node_modules/@hobo/core/dist/order.js");
	const expected = parse(`
function ordering(negative, positive) {
	if (negative) return -1;
	return positive ? 1 : 0;
}
function compareFiniteNumbers(left, right) {
	return ordering(left < right, left > right);
}
export function instant(milliseconds) {
	if (!Number.isFinite(milliseconds)) {
		throw new RangeError($message);
	}
	return (milliseconds === 0 ? 0 : milliseconds);
}
export function compareInstants(left, right) {
	return compareFiniteNumbers(left, right);
}`);
	function inspect(code: string) {
		const relevant = [];
		for (const stmt of parse(code).statements) {
			if (ts.isVariableStatement(stmt)) {
				ok(stmt.declarationList.flags & ts.NodeFlags.Const);
				for (const decl of stmt.declarationList.declarations)
					ok(
						ts.isIdentifier(decl.name) &&
							decl.initializer &&
							ts.isRegularExpressionLiteral(decl.initializer),
					);
				continue;
			}
			ok(ts.isFunctionDeclaration(stmt) && stmt.name);
			if (
				[
					"ordering",
					"compareFiniteNumbers",
					"instant",
					"compareInstants",
				].includes(stmt.name.text)
			)
				relevant.push(stmt.getText());
		}
		bind(expected, parse(relevant.join("\n")), new Map());
	}
	inspect(source);
	throws(() =>
		inspect(
			source.replace(
				"ordering(left < right, left > right);\n}\nfunction daysInMonth",
				"ordering(left <= right, left > right);\n}\nfunction daysInMonth",
			),
		),
	);
	throws(() =>
		inspect(
			source.replace(
				"compareFiniteNumbers(left, right);",
				"compareFiniteNumbers(right, left);",
			),
		),
	);
	return new URL("../node_modules/@hobo/core/dist/order.js", import.meta.url)
		.href;
}

let verified = false;
export function verifyNetworkParser() {
	if (verified) return;
	const wrapper = compiledManifestSource;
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
		new Set([...generated, verifyClock()]),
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
				"../node_modules/@hobo/core/dist/order.js",
				import.meta.url,
			),
			"@hobo/economics-calculator": pathToFileURL(
				repoPath(import.meta.url, "packages/internal/economics/calculator"),
			),
		},
	);

	verified = true;
}
