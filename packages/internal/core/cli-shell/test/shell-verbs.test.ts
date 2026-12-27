import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CANONICAL_VERBS, helpText, verbHelpText } from "../src/index.js";

const canonicalVerbNames = [
	"up",
	"down",
	"dev",
	"new",
	"login",
	"connection",
	"identity",
	"trails",
	"access",
	"feature",
	"ci",
	"cd",
	"fleet",
	"incident",
	"claim",
	"recipes",
	"offer",
	"plan",
	"verify",
	"can-deploy",
	"status",
	"inspect",
	"logs",
	"doctor",
	"messaging",
	"codegen",
	"build",
	"collect",
	"stub",
	"drift",
	"add",
	"registry",
	"import",
	"generate",
	"sandbox",
	"test",
	"attest",
	"erase",
	"broker",
	"station",
	"serve",
	"replay",
	"derivative",
	"runbook",
];

describe("public CLI verbs", () => {
	it("lists the supported commands in the same order in the catalog and help", () => {
		expect(CANONICAL_VERBS.map(({ name }) => name)).toEqual(canonicalVerbNames);
		const rows = helpText()
			.split("Canonical verbs:\n")[1]
			?.trimEnd()
			.split("\n");
		expect(rows?.map((row) => row.trimStart().split(/\s+/u)[0])).toEqual(
			canonicalVerbNames,
		);
	});

	it.each(canonicalVerbNames)(
		"gives hobo %s usage and examples of that verb, in user terms",
		(name) => {
			for (const options of [
				{ implemented: true },
				{ implemented: false },
				{},
			]) {
				const help = verbHelpText(name, options);
				expect(help).not.toMatch(/dispatches|composition root/u);
				const usage = help.split("Usage:\n")[1]?.split("\n\n")[0] ?? "";
				const usageLines = usage.split("\n").filter((line) => line !== "");
				expect(usageLines.length).toBeGreaterThan(0);
				expect(usageLines[0]?.trim()).toMatch(
					new RegExp(`^hobo ${name}(\\s|$)`, "u"),
				);
				const examples =
					help.split(/^Examples?:\n/mu)[1]?.split("\n\n")[0] ?? "";
				for (const line of examples.split("\n").filter(Boolean))
					expect(line.trim()).toMatch(new RegExp(`^hobo ${name}(\\s|$)`, "u"));
			}
		},
	);

	it("names every verb's required arguments and how to run it", () => {
		for (const verb of CANONICAL_VERBS) {
			for (const line of verb.usage ?? [])
				expect(line.startsWith(`hobo ${verb.name}`)).toBe(true);
			for (const line of verb.examples ?? [])
				expect(line.startsWith(`hobo ${verb.name} `)).toBe(true);
		}
		const help = verbHelpText("offer", { implemented: true });
		expect(help).toContain("hobo offer <recipe-id>");
		expect(help).toContain("Compile a deployment offer");
		expect(help).toContain("hobo offer accept <recipe-id>");
		expect(verbHelpText("add")).toContain("hobo add <provider>");
		expect(verbHelpText("runbook")).toContain("hobo runbook <file>");
	});

	it("does not present a verb that records consent as read-only", () => {
		expect(CANONICAL_VERBS.find(({ name }) => name === "offer")?.role).toBe(
			"identity",
		);
	});

	it("documents signing out of a relay everywhere", () => {
		const help = verbHelpText("login", { implemented: true });
		expect(help).toContain("hobo login --relay <https-origin> [--revoke]");
		expect(help).toMatch(/--revoke signs the owner out .*every machine/u);
		expect(help).toContain("hobo-secret-writer");
	});

	it("distinguishes doctor advice from permission repairs", () => {
		const help = verbHelpText("doctor");
		expect(help).toMatch(/--assist .*advice/u);
		expect(help).toMatch(/--fix .*permissions/u);
		expect(help).toContain("Neither is available with --offline");
		expect(help).toContain("hobo doctor --assist --fix");
	});

	it("tells the owner how to record live Netlify evidence", () => {
		expect(verbHelpText("attest")).toContain("hobo attest netlify");
	});

	it("directs local operators from deployment to diagnostics in the same home", () => {
		expect(verbHelpText("up")).toContain("hobo doctor");
		for (const verb of ["up", "doctor"]) {
			expect(verbHelpText(verb)).toContain("--home <path>");
		}
	});
});

describe("verbs subpath export", () => {
	it("serves the verb catalog from a module with no imports, for browser consumers", async () => {
		const manifest = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		expect(manifest.exports["./verbs"]).toEqual({
			types: "./dist/verbs.d.ts",
			default: "./dist/verbs.js",
		});
		const source = readFileSync(
			new URL("../src/verbs.ts", import.meta.url),
			"utf8",
		);
		expect(source).not.toMatch(/^\s*import\s/mu);
		const verbs = await import("@hobo/cli-shell/verbs");
		expect(verbs.CANONICAL_VERBS).toEqual(CANONICAL_VERBS);
		expect(verbs.verbHelpText("plan")).toContain("Usage:");
	});
});
