import { basename } from "node:path";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/cli-to-patterns.pact.json" with {
	type: "json",
};
import {
	loadPatternCatalog,
	PatternKind,
	resolveCliStarterId,
} from "../src/index.js";

const catalog = loadPatternCatalog();

function answer({
	method,
	path,
}: (typeof pact.interactions)[number]["request"]) {
	expect(`${method} ${path}`).toMatch(/^GET \/patterns\/[a-z.]+$/u);
	const id = resolveCliStarterId(basename(path), catalog);
	const starter = catalog.patterns.find((pattern) => pattern.id === id);
	return starter === undefined
		? { status: 404 }
		: {
				status: 200,
				body: {
					id: starter.id,
					kind: PatternKind[starter.kind].toLowerCase(),
				},
			};
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request)).toEqual(response);
});
