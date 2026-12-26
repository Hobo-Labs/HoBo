import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { appCommands, readContributedApp } from "../src/index.js";

const fixtures = path.join(import.meta.dirname, "../data-models/fixtures");
const read = (file: string) => readFileSync(path.join(fixtures, file), "utf8");
const valid = read("valid/hello-card.json");

function example() {
	const check = readContributedApp(valid);
	if (!check.ok) throw new Error("The example was refused.");
	return check.app;
}

const changed = (change: JsonObject) =>
	readContributedApp(JSON.stringify({ ...example(), ...change }));

const pathsOf = (check: ReturnType<typeof readContributedApp>) =>
	check.ok ? [] : check.problems.map((problem) => problem.path);

const target = {
	id: "computer",
	name: "This computer",
	offer: "Private page",
	evidence: { mode: "local", availability: "available" },
};

describe("readContributedApp", () => {
	it("reads the example", () => {
		expect(example()).toMatchObject({
			id: "hello-card",
			targets: [{ evidence: { mode: "emulator" } }],
		});
	});

	it("names the field behind each refused example", () => {
		const refusals = readdirSync(path.join(fixtures, "invalid")).map((file) => [
			path.basename(file, ".json"),
			pathsOf(readContributedApp(read(`invalid/${file}`))).join(),
		]);
		expect(Object.fromEntries(refusals)).toEqual({
			"claims-verified": "/verified",
			"folder-escapes": "/folder",
			"later-format": "/schemaVersion",
			markup: "/outcome",
			"no-health-probe": "/health",
			"no-license": "/notices",
			"script-link": "/support",
			"secret-without-reference": "/credentials/0/reference",
			"setup-command": "/setupCommand",
			"shell-in-repository": "/source/repository",
			"verified-in-title": "/title",
		});
	});

	it.each<[string, JsonObject, string]>([
		["a missing field", { teardown: { keeps: [] } }, "/teardown/removes"],
		[
			"a test result the author wrote",
			{
				targets: [
					{
						...target,
						evidence: {
							mode: "live",
							availability: "available",
							run: { outcome: "passed" },
						},
					},
				],
			},
			"/targets/0/evidence/run",
		],
		[
			"a second target with the same ID",
			{ targets: [target, target] },
			"/targets/1/id",
		],
		[
			"a target without a health probe",
			{ targets: [target, { ...target, id: "server" }] },
			"/health",
		],
		[
			"a probe of an unknown target",
			{
				health: [
					{ target: "computer", path: "/", status: 200 },
					{ target: "server", path: "/", status: 200 },
				],
			},
			"/health/1/target",
		],
		[
			"an undeclared output secret",
			{
				outputs: [
					{ name: "Key", use: "Connect.", reference: "owner://OTHER_KEY" },
				],
			},
			"/outputs/0/reference",
		],
		["a short password", { outcome: "password=hunter2" }, "/outcome"],
		["look-alike letters", { title: "Hello (V\u0435rified)" }, "/title"],
		[
			"a secret that HoBo keeps",
			{
				generatedSecrets: [
					{
						name: "Key",
						reference: "owner://HOBO_AUTH_SECRET",
						purpose: "Signs in.",
					},
				],
				outputs: [{ name: "Address", use: "Open it." }],
			},
			"/generatedSecrets/0/reference",
		],
		[
			"a default outside the options",
			{
				settings: [{ question: "Who?", options: ["A", "B"], standard: "C" }],
			},
			"/settings/0/standard",
		],
	])("refuses %s", (_name, change, field) => {
		expect(pathsOf(changed(change))).toEqual([field]);
	});

	it("refuses a credential without repeating it", () => {
		const secret = ["ghp", "a1".repeat(18)].join("_");
		const check = changed({ outcome: `Use ${secret}`, [secret]: 1 });
		expect(pathsOf(check)).toEqual(["/outcome", ""]);
		expect(JSON.stringify(check)).not.toContain(secret);
	});

	it("reads a line that only mentions a key", () => {
		const line = "A session key: 256-bit random value.";
		expect(pathsOf(changed({ requirements: [line] }))).toEqual([]);
	});

	it("gives a reason for text that isn’t valid Unicode", () => {
		const evidence = { mode: "\ud800", availability: "available" };
		expect(pathsOf(changed({ targets: [{ ...target, evidence }] }))).toEqual([
			"/targets/0/evidence/mode",
		]);
	});

	it("refuses a deeply nested file", () => {
		const nested = `${"[".repeat(9_000)}${"]".repeat(9_000)}`;
		const check = readContributedApp(
			`{"schemaVersion":"hobo.contributed-app/v1","x":${nested}}`,
		);
		expect(check).toMatchObject({
			ok: false,
			problems: [{ message: "is nested too deeply" }],
		});
	});
});

describe("appCommands", () => {
	it("starts only the reviewed commit", () => {
		expect(appCommands(example(), "hobo")).toEqual({
			start: [
				"git clone --no-checkout 'https://example.com/contributor/hello-card' hello-card",
				"git -C hello-card checkout --detach '0123456789abcdef0123456789abcdef01234567^{commit}'",
				"hobo up --cwd 'hello-card/app'",
			].join(" && "),
			remove: "hobo down --cwd 'hello-card/app'",
		});
	});
});
