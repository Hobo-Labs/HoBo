import { describe, expect, it } from "vitest";
import { githubApiUrl } from "../src/github.ts";

describe("githubApiUrl", () => {
	it("allows the poller's recent-completed-runs query", () => {
		expect(
			githubApiUrl(
				"/repos/o/r/actions/runs?status=completed&created=%3E%3D2026-11-02T10:00:00.000Z&per_page=50",
			),
		).toContain("status=completed");
	});
	it("rejects a created filter that is not a lower bound timestamp", () => {
		expect(() =>
			githubApiUrl("/repos/o/r/actions/runs?created=2026-11-02"),
		).toThrow("invalid GitHub API created");
	});
	it.each([
		"/repos/o/r/pulls?state=open&sort=created&direction=asc&per_page=5&page=1",
		`/repos/o/r/actions/runs?head_sha=${"a".repeat(40)}&per_page=10`,
	])("allows the CI agent's evidence query %s", (path) => {
		expect(githubApiUrl(path)).toBe(`https://api.github.com${path}`);
	});
	it.each([
		["sort=updated", "sort"],
		["direction=up", "direction"],
		["head_sha=main", "head_sha"],
	])("rejects %s", (query, key) => {
		expect(() => githubApiUrl(`/repos/o/r/pulls?${query}`)).toThrow(
			`invalid GitHub API ${key}`,
		);
	});
});
