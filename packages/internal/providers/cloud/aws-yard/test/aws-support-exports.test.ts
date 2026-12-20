import { readFileSync } from "node:fs";
import { CATALOG } from "@hobo/bindles";
import { expect, it } from "vitest";
import { describeAwsPrimitiveSupport } from "../src/aws.js";

it("covers the primitive catalog and only advertises exported AWS mapper paths", () => {
	const report = describeAwsPrimitiveSupport(CATALOG);
	expect(report.map(({ kind }) => kind)).toEqual(
		CATALOG.map(({ factory }) => factory),
	);
	const manifest = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	) as { exports: Record<string, { types: string; default: string }> };
	const paths = report.flatMap(({ limitations }) =>
		limitations.flatMap((limitation) =>
			Array.from(
				limitation.matchAll(/@hobo(?:-labs)?\/yard-aws\/([a-z0-9-]+)/gu),
				(match) => match[1],
			),
		),
	);
	expect(paths.length).toBeGreaterThan(0);
	for (const path of paths)
		expect(Object.hasOwn(manifest.exports, `./${path}`)).toBe(true);
});
