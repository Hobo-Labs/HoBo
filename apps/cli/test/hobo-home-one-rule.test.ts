import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const sourceDir = join(import.meta.dirname, "..", "src");
const RAW_HOME_READ =
	/(?:\?\.|\.)\s*HOBO_HOME\b|\[\s*["'`]HOBO_HOME["'`]\s*\]|\{[^{}=;]*\bHOBO_HOME\b[^{}=;]*\}\s*=(?![=>])/u;
const OWN_HOME_DEFAULT = /homedir\(\)[^;]*["'`/]\.hobo\b/u;

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return entry.name.endsWith(".ts") ? [path] : [];
	});
}

describe("the HoBo home is named by one rule", () => {
	it("recognises a raw read of HOBO_HOME and not a value handed to a child", () => {
		for (const source of [
			"const home = process.env.HOBO_HOME;",
			"env.HOBO_HOME ?? fallback",
			"deps.env?.HOBO_HOME",
			'process.env["HOBO_HOME"]',
			'env?.["HOBO_HOME"]',
			"vars.HOBO_HOME",
			"const { HOBO_HOME } = process.env;",
			"const { HOBO_HOME: home, PATH } = env;",
		])
			expect(RAW_HOME_READ.test(source), source).toBe(true);
		for (const source of [
			"{ ...process.env, HOBO_HOME: home }",
			'"Set HOBO_HOME to choose an alternate install root."',
			"defaultHoboHome(env)",
		])
			expect(RAW_HOME_READ.test(source), source).toBe(false);
	});

	it("recognises a source that spells the default home itself", () => {
		for (const source of [
			'join(homedir(), ".hobo", "fleet")',
			"`${homedir()}/.hobo/fleet`",
		])
			expect(OWN_HOME_DEFAULT.test(source), source).toBe(true);
		for (const source of ['join(homedir(), ".config")', "defaultHoboHome(env)"])
			expect(OWN_HOME_DEFAULT.test(source), source).toBe(false);
	});

	it("no CLI source reads HOBO_HOME or spells its default itself: each asks the resolver", () => {
		const reading = sources(sourceDir)
			.filter((path) => {
				const text = readFileSync(path, "utf8");
				return RAW_HOME_READ.test(text) || OWN_HOME_DEFAULT.test(text);
			})
			.map((path) => relative(sourceDir, path).split("\\").join("/"));
		expect(reading).toEqual([]);
	});
});
