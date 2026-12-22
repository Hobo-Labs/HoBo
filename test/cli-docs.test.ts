import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { undeclaredOptions } from "@hobo/cli-shell";
import { CANONICAL_VERBS } from "@hobo/cli-shell/verbs";
import { test } from "vitest";
import {
	checkCliDocs,
	lintMarkdownContent,
	loadCliSpec,
} from "../scripts/checks/cli-docs.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("canonical CLI spec maps every verb to an implementation issue", async () => {
	const spec = await loadCliSpec(root);
	const verbs = new Map(spec.verbs.map((verb) => [verb.name, verb]));

	assert.equal(
		verbs.get("up")?.implementationIssues.includes("HOBO-130"),
		true,
	);
	// `deploy` is the attested CD observe family (status|logs|rollback), not lifecycle shipping.
	assert.equal(verbs.has("deploy"), true);
	assert.equal(verbs.has("trails"), true);
	assert.equal(verbs.has("doctor"), true);
	assert.deepEqual(
		[...verbs.keys()].sort(),
		CANONICAL_VERBS.map((verb) => verb.name).sort(),
	);
	assert.equal(verbs.has("forge"), false);

	for (const verb of spec.verbs) {
		assert.match(
			verb.implementationIssues.join(" "),
			/(?:HOBO|ADR)-\d+/,
			`${verb.name} must cite at least one HOBO-* or ADR-* reference`,
		);
	}

	assert.equal(
		spec.retiredAliases.find((alias) => alias.name === "deploy"),
		undefined,
		"lifecycle deploy must not be retired while deploy is a canonical CD verb",
	);
});

const CHECKED_BY_THEIR_PACKAGE =
	/^(?:apps\/cli|packages\/internal\/core\/cli-shell)\//u;
const NOT_A_SUGGESTION =
	/^external\/|\/_generated\/|\/(?:test|fixtures)\/|\.test\./u;

function commandTexts(file: string, text: string): readonly string[] {
	const lines = text.replaceAll("\\\n", " ").split("\n");
	if (!file.endsWith(".md")) return lines;
	let fenced = false;
	return lines.flatMap((line) => {
		if (line.trimStart().startsWith("```")) {
			fenced = !fenced;
			return [];
		}
		return fenced
			? [line]
			: [...line.matchAll(/`([^`]+)`/gu)].map(([, span = ""]) => span);
	});
}

function refusedSuggestions(file: string, text: string): readonly string[] {
	return commandTexts(file, text).flatMap((command) =>
		undeclaredOptions(command).map(
			(refused) => `${file}: ${refused.command} ${refused.option}`,
		),
	);
}

test("guides and sources suggest only options the shell parser accepts", () => {
	const files = execFileSync(
		"git",
		[
			"ls-files",
			"-z",
			"*.md",
			"*.ts",
			"*.tsx",
			"*.mts",
			"*.astro",
			"*.sh",
			"*.yml",
			"*.yaml",
		],
		{ cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	)
		.split("\0")
		.filter(
			(file) =>
				file !== "" &&
				!CHECKED_BY_THEIR_PACKAGE.test(file) &&
				!NOT_A_SUGGESTION.test(file),
		);
	assert.ok(files.includes("docs/reference/cli-verbs.md"));
	assert.ok(files.includes("examples/cd-gitlab/ci/.gitlab-ci.yml"));
	assert.deepEqual(
		files.flatMap((file) => {
			const text = readFileSync(path.join(root, file), "utf8");
			return /\bhobo [a-z]/u.test(text) ? refusedSuggestions(file, text) : [];
		}),
		[],
	);
});

test("a refused option is named in a code span and in a fenced block", () => {
	assert.deepEqual(
		refusedSuggestions(
			"guide.md",
			[
				"Run `hobo up ./platform --seed` with `--strategy`.",
				"```sh",
				"hobo deploy agent run --feed https://station.example/v1/cd/ \\",
				"  --station https://station.example",
				"```",
			].join("\n"),
		),
		["guide.md: hobo up --seed", "guide.md: hobo deploy agent run --station"],
	);
});

test("a refused option is named in a CI file", () => {
	assert.deepEqual(
		refusedSuggestions(
			"ci.yml",
			'    - hobo deploy source poll billing --publisher-token-stdin <<<"$TOKEN"',
		),
		["ci.yml: hobo deploy source poll --publisher-token-stdin"],
	);
});

test("repository docs contain no unreconciled CLI command mentions", async () => {
	const result = await checkCliDocs({ root });
	assert.deepEqual(result.problems, []);
});

test("fenced command examples reject retired lifecycle verbs", async () => {
	const spec = await loadCliSpec(root);
	const problems = lintMarkdownContent(
		"bad.md",
		["```bash", "hobo destroy --camp prod", "hobo teardown", "```"].join("\n"),
		spec,
	);

	assert.deepEqual(
		problems.map((problem) => problem.command),
		["hobo destroy", "hobo teardown"],
	);
});

test("cli package summaries reject retired and unknown pipe-delimited verbs", async () => {
	const spec = await loadCliSpec(root);
	const problems = lintMarkdownContent(
		"packages.md",
		"  cli/ @hobo/commands hobo dev|plan|inspect|login|registry|doctor|forge\n",
		spec,
	);

	assert.deepEqual(
		problems.map((problem) => problem.command),
		["hobo forge"],
	);
});

test("doc checker can scan a focused docs tree", async () => {
	const tempRoot = await mkdtemp(path.join(tmpdir(), "hobo-cli-docs-"));

	try {
		await writeFile(
			path.join(tempRoot, "ok.md"),
			["```bash", "hobo up --camp prod", "hobo down --camp pr-1", "```"].join(
				"\n",
			),
		);

		const result = await checkCliDocs({
			root,
			files: [path.join(tempRoot, "ok.md")],
		});
		assert.deepEqual(result.problems, []);
	} finally {
		await rm(tempRoot, { recursive: true, force: true });
	}
});
