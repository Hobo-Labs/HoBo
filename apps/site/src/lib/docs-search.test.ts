import { describe, expect, it } from "vitest";

import { nav } from "../nav";
import { docsSearchEntries, docsSearchFilter } from "./docs-search";

describe("docs search index", () => {
	it("includes getting started, examples, legal-adjacent trail map, and the CLI guide", () => {
		const entries = docsSearchEntries(nav);
		const slugs = entries.map((entry) => entry.slug);
		expect(slugs).toContain("/guide/getting-started/");
		expect(slugs).toContain("/examples/");
		expect(slugs).toContain("/guide/status/");
		expect(slugs).toContain("/guide/cli/");
		expect(slugs).toContain("/primitives/");
	});
});

describe("docs search filter", () => {
	const matches = (query: string) =>
		docsSearchEntries(nav)
			.filter((entry) => docsSearchFilter(query)(entry.haystack))
			.map((entry) => entry.slug);

	it("finds words in a path, title and section in any order", () => {
		expect(matches("  GUIDE   started GettING ")).toContain(
			"/guide/getting-started/",
		);
		expect(matches("/guide/getting-started/")).toContain(
			"/guide/getting-started/",
		);
	});

	it("requires every term and clears back to all pages", () => {
		expect(matches("guide nonexistent-term")).toEqual([]);
		expect(matches("   ")).toHaveLength(docsSearchEntries(nav).length);
	});
});
