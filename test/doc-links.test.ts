import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { checkDocLinks, runDocLinkCheck } from "../scripts/checks/doc-links.js";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

async function withDocsFixture(callback: (root: string) => Promise<void>) {
	const root = await mkdtemp(path.join(tmpdir(), "hobo-doc-links-"));

	try {
		await mkdir(path.join(root, "docs", "guide"), { recursive: true });
		await writeFile(
			path.join(root, "docs", "guide", "target.md"),
			[
				"# Target",
				"",
				"## Second `Part` & more ##",
				"",
				"### Pinned {#pinned-id}",
				"",
				"A line with # Not a heading",
			].join("\n"),
		);
		return await callback(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function problemsFor(root: string, lines: string[]) {
	await writeFile(
		path.join(root, "docs", "guide", "source.md"),
		lines.join("\n"),
	);
	return (await checkDocLinks({ root })).problems;
}

test("doc link checker rejects broken relative links and anchors", async () => {
	await withDocsFixture(async (root) => {
		const problems = await problemsFor(root, [
			"# Source",
			"",
			"[missing file](./missing.md)",
			"[missing anchor](./target.md#missing-section)",
		]);

		assert.deepEqual(problems, [
			{
				code: "broken-link",
				file: "docs/guide/source.md",
				line: 3,
				target: "./missing.md",
				message: "missing markdown link target: ./missing.md",
			},
			{
				code: "broken-anchor",
				file: "docs/guide/source.md",
				line: 4,
				target: "[missing anchor](./target.md#missing-section)",
				message: "missing anchor #missing-section in ./target.md",
			},
		]);
	});
});

test("doc link checker reports a malformed percent escape as one broken link", async () => {
	await withDocsFixture(async (root) => {
		const problems = await problemsFor(root, [
			"# Source",
			"",
			"[bad](./100%.md)",
		]);

		assert.deepEqual(
			problems.map((problem) => [problem.code, problem.target]),
			[["broken-link", "./100%.md"]],
		);
	});
});

test("doc link checker accepts headings, explicit ids, angle links and external links", async () => {
	await withDocsFixture(async (root) => {
		const problems = await problemsFor(root, [
			"# Source",
			"",
			"[plain](./target.md#target)",
			"[code and closing hashes](./target.md#second-part--more)",
			"[explicit id](./target.md#Pinned-Id)",
			"[slug beside id](target.md#pinned)",
			"[angle](<./target.md>)",
			"[encoded](./target%2Emd)",
			"[https](https://example.com/missing.md)",
			"[http](http://example.com/missing.md)",
			"[mail](mailto:someone@example.com)",
			"[code file](./missing.ts)",
			"[directory](./missing/)",
		]);

		assert.deepEqual(problems, []);
	});
});

test("doc link checker reads only real headings as anchors", async () => {
	await withDocsFixture(async (root) => {
		const problems = await problemsFor(root, [
			"# Source",
			"",
			"[inline hash](./target.md#not-a-heading)",
		]);

		assert.deepEqual(
			problems.map((problem) => problem.code),
			["broken-anchor"],
		);
	});
});

test("doc link checker rejects broken same-file anchors", async () => {
	await withDocsFixture(async (root) => {
		const problems = await problemsFor(root, [
			"# Source",
			"",
			"## Present {#kept}",
			"",
			"[local](#present)",
			"[explicit](#kept)",
			"[missing local anchor](#not-here)",
		]);

		assert.deepEqual(problems, [
			{
				code: "broken-anchor",
				file: "docs/guide/source.md",
				line: 7,
				target: "[missing local anchor](#not-here)",
				message: "missing anchor #not-here in docs/guide/source.md",
			},
		]);
	});
});

test("doc link checker scans the root instruction files", async () => {
	await withDocsFixture(async (root) => {
		await writeFile(path.join(root, "AGENTS.md"), "[gone](docs/gone.md)");
		await writeFile(path.join(root, "README.md"), "[ok](AGENTS.md)");
		await writeFile(
			path.join(root, "docs", "guide", "notes.txt"),
			"[gone](./gone.md)",
		);

		const result = await checkDocLinks({ root });

		assert.deepEqual(
			result.problems.map((problem) => [problem.file, problem.target]),
			[["AGENTS.md", "docs/gone.md"]],
		);
	});
});

test("doc link checker limits an explicit file list to those files", async () => {
	await withDocsFixture(async (root) => {
		await writeFile(path.join(root, "AGENTS.md"), "[gone](docs/gone.md)");
		await writeFile(path.join(root, "README.md"), "[ok](AGENTS.md)");

		const result = await checkDocLinks({ root, files: ["README.md"] });

		assert.deepEqual(result.problems, []);
	});
});

test("doc link checker CLI reports each problem and fails only when there is one", async () => {
	await withDocsFixture(async (root) => {
		const clean: string[] = [];
		assert.equal(await runDocLinkCheck(root, (line) => clean.push(line)), 0);
		assert.deepEqual(clean, []);

		await writeFile(path.join(root, "README.md"), "\n[gone](./gone.md)");
		const reported: string[] = [];
		assert.equal(await runDocLinkCheck(root, (line) => reported.push(line)), 1);
		assert.deepEqual(reported, [
			"README.md:2 broken-link - missing markdown link target: ./gone.md",
		]);
	});
});

test("repository docs have no broken relative links", {
	timeout: 120_000,
}, async () => {
	const result = await checkDocLinks({ root: repoRoot });
	assert.deepEqual(result.problems, []);
});
