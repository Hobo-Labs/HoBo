import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CUE_VERSION } from "@hobo/repo-root";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	cueArchiveName,
	ensureCueBinary,
	readFileStat,
	vetCueConstraints,
	withTempDirectory,
} from "../src/cue.js";
import type { DataModelPackage } from "../src/types.js";

const dirs: string[] = [];
const originalPath = process.env.PATH;

beforeEach(() => {
	vi.stubGlobal(
		"fetch",
		vi.fn().mockRejectedValue(new Error("offline test fixture")),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	process.env.PATH = originalPath;
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "hobo-cue-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function fakeCueOnPath(body: string): string {
	const dir = tempDir("hobo-cue-bin-");
	const bin = join(dir, "cue");
	writeFileSync(
		bin,
		[
			"#!/usr/bin/env node",
			"const argv = process.argv.slice(2);",
			`if (argv[0] === "version") { process.stdout.write("cue version ${CUE_VERSION}\\n"); process.exit(0); }`,
			body,
		].join("\n"),
		{ mode: 0o755 },
	);
	chmodSync(bin, 0o755);
	process.env.PATH = `${dir}:${dirname(process.execPath)}`;
	return dir;
}

function dataModelPackage(fixtures: {
	valid?: readonly string[];
	invalid?: readonly string[];
}) {
	const root = tempDir("hobo-cue-pkg-");
	const dataModelsDir = join(root, "data-models");
	mkdirSync(dataModelsDir, { recursive: true });
	const schema = join(dataModelsDir, "order_line.cue");
	writeFileSync(schema, "#OrderLine: { qty: int }\n");
	for (const [kind, names] of [
		["valid", fixtures.valid ?? []],
		["invalid", fixtures.invalid ?? []],
	] as const) {
		if (names.length === 0) continue;
		const dir = join(dataModelsDir, "fixtures", kind);
		mkdirSync(dir, { recursive: true });
		for (const name of names) writeFileSync(join(dir, name), "{}\n");
	}
	const pkg: DataModelPackage = {
		name: "orders",
		packageDir: root,
		dataModelsDir,
		generatedDir: join(root, "src", "_generated"),
		cueSchemas: [schema],
	};
	return { root, pkg };
}

describe("finding the CUE binary", () => {
	it("uses a matching `cue` already on PATH", async () => {
		fakeCueOnPath("process.exit(0);");
		expect(await ensureCueBinary(tempDir())).toBe("cue");
	});

	it("ignores a `cue` whose version probe fails", async () => {
		const dir = tempDir("hobo-cue-bin-");
		const bin = join(dir, "cue");
		writeFileSync(
			bin,
			[
				"#!/usr/bin/env node",
				`process.stdout.write("cue version ${CUE_VERSION}\\n");`,
				"process.exit(1);",
			].join("\n"),
			{ mode: 0o755 },
		);
		chmodSync(bin, 0o755);
		process.env.PATH = `${dir}:${dirname(process.execPath)}`;
		await expect(ensureCueBinary(tempDir())).rejects.toThrow();
	});

	it("ignores a `cue` whose version does not match", async () => {
		fakeCueOnPath("process.exit(0);");
		const dir = tempDir("hobo-cue-bin-");
		const bin = join(dir, "cue");
		writeFileSync(
			bin,
			[
				"#!/usr/bin/env node",
				'process.stdout.write("cue version v0.9.0\\n");',
				"process.exit(0);",
			].join("\n"),
			{ mode: 0o755 },
		);
		chmodSync(bin, 0o755);
		process.env.PATH = `${dir}:${dirname(process.execPath)}`;
		await expect(ensureCueBinary(tempDir())).rejects.toThrow();
	});

	for (const [scenario, version, code] of [
		["wrong version", "v0.9.0", 0],
		["failed probe", CUE_VERSION, 1],
		["valid probe", CUE_VERSION, 0],
	] as const) {
		it(`checks the cached CUE binary without replacing it: ${scenario}`, async () => {
			const root = tempDir();
			process.env.PATH = root;
			const bin = join(root, ".tools", "cue", CUE_VERSION, "cue");
			mkdirSync(dirname(bin), { recursive: true });
			writeFileSync(
				bin,
				`#!/bin/sh\necho 'cue version ${version}'\nexit ${code}\n`,
				{
					mode: 0o755,
				},
			);
			const before = await readFileStat(bin);
			if (code === 0 && version === CUE_VERSION)
				expect(await ensureCueBinary(root)).toBe(bin);
			else
				await expect(ensureCueBinary(root)).rejects.toThrow(
					"failed its version check",
				);
			expect(await readFileStat(bin)).toEqual(before);
			expect(fetch).not.toHaveBeenCalled();
		});
	}

	function pinnedDownload(bytes: Buffer<ArrayBuffer>): string {
		const root = tempDir();
		const wrongVersion = join(root, "cue");
		writeFileSync(wrongVersion, "#!/bin/sh\necho 'cue version v0.9.0'\n", {
			mode: 0o755,
		});
		process.env.PATH = `${root}:${originalPath}`;
		const archive = cueArchiveName();
		writeFileSync(
			join(root, "mise.lock"),
			[
				'[tools.cue."platforms.host"]',
				`checksum = "sha256:${createHash("sha256").update(bytes).digest("hex")}"`,
				`url = "https://github.com/cue-lang/cue/releases/download/${CUE_VERSION}/${archive}"`,
			].join("\n"),
		);
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(bytes)));
		return root;
	}

	function archiveOf(name: string): Buffer<ArrayBuffer> {
		const dir = tempDir();
		writeFileSync(
			join(dir, name),
			`#!/bin/sh\necho 'cue version ${CUE_VERSION}'\n`,
		);
		execFileSync("tar", ["-czf", "archive.tar.gz", name], { cwd: dir });
		return readFileSync(join(dir, "archive.tar.gz"));
	}

	it("unpacks the pinned archive once and then uses the cached binary", async () => {
		const root = pinnedDownload(archiveOf("cue"));
		const target = join(root, ".tools", "cue", CUE_VERSION, "cue");
		expect(await ensureCueBinary(root)).toBe(target);
		expect(await ensureCueBinary(root)).toBe(target);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each([
		["is not an archive", () => Buffer.from("not gzip"), /failed to extract/u],
		["holds no cue", () => archiveOf("other"), /missing after extract/u],
	])("refuses a pinned download that %s", async (_label, bytes, message) => {
		await expect(ensureCueBinary(pinnedDownload(bytes()))).rejects.toThrow(
			message,
		);
	});

	it("never silently returns an unusable binary", async () => {
		process.env.PATH = dirname(process.execPath);
		await expect(ensureCueBinary(tempDir())).rejects.toThrow();
	});
});

describe("vetting a package's fixtures", () => {
	it("reports ok when every fixture behaves", async () => {
		fakeCueOnPath(`
			const isInvalid = argv.some((a) => a.includes("invalid"));
			process.exit(isInvalid ? 1 : 0);
		`);
		const { root, pkg } = dataModelPackage({
			valid: ["good.json"],
			invalid: ["bad.json"],
		});
		const result = await vetCueConstraints(pkg, root);
		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
	});

	it("reports a violation when a valid fixture fails", async () => {
		fakeCueOnPath(
			'process.stderr.write("qty: incomplete value"); process.exit(1);',
		);
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		const result = await vetCueConstraints(pkg, root);
		expect(result.ok).toBe(false);
		expect(result.violations).toHaveLength(1);
	});

	it("names the fixture that failed", async () => {
		fakeCueOnPath("process.exit(1);");
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		const result = await vetCueConstraints(pkg, root);
		expect(result.violations[0]?.message).toContain("good.json");
	});

	it("carries CUE's own explanation into the violation", async () => {
		fakeCueOnPath(
			'process.stderr.write("qty: incomplete value int"); process.exit(1);',
		);
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		const result = await vetCueConstraints(pkg, root);
		expect(result.violations[0]?.message).toContain("incomplete value int");
	});

	it.each(["stderr", "stdout"])(
		"stops when CUE itself fails on a batch and explains on %s",
		async (stream) => {
			fakeCueOnPath(
				`process.${stream}.write("cannot load package"); process.exit(2);`,
			);
			const { root, pkg } = dataModelPackage({ valid: ["a.json", "b.json"] });
			await expect(vetCueConstraints(pkg, root)).rejects.toThrow(
				"cue vet exited 2: cannot load package",
			);
		},
	);

	it("falls back to stdout when CUE said nothing on stderr", async () => {
		fakeCueOnPath(
			'process.stdout.write("conflicting values"); process.exit(1);',
		);
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		const result = await vetCueConstraints(pkg, root);
		expect(result.violations[0]?.message).toContain("conflicting values");
	});

	it("reports a violation when an invalid fixture passes", async () => {
		fakeCueOnPath("process.exit(0);");
		const { root, pkg } = dataModelPackage({ invalid: ["bad.json"] });
		const result = await vetCueConstraints(pkg, root);
		expect(result.ok).toBe(false);
		expect(result.violations[0]?.message).toContain("expected invalid fixture");
	});

	it("attributes each violation to its package", async () => {
		fakeCueOnPath("process.exit(1);");
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		const result = await vetCueConstraints(pkg, root);
		expect(result.violations[0]?.package).toBe("orders");
	});

	it("names the schema as the constraint", async () => {
		fakeCueOnPath("process.exit(1);");
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		expect(result_constraint(await vetCueConstraints(pkg, root))).toBe(
			"order_line.cue",
		);
	});

	it("batches valid records but checks each negative control separately", async () => {
		const log = join(tempDir(), "calls");
		fakeCueOnPath(`
			const files = argv.filter(a => a.endsWith(".json")).map(a => require("node:path").basename(a));
			require("node:fs").appendFileSync(${JSON.stringify(log)}, files.join(",") + "\\n");
			process.exit(files.includes("bad.json") ? 1 : 0);
		`);
		const { root, pkg } = dataModelPackage({
			valid: ["b.json", "a.json"],
			invalid: ["bad.json", "unexpected.json"],
		});
		const result = await vetCueConstraints(pkg, root);
		expect((await readFileStat(log)).content.trim()).toBe(
			"a.json,b.json\nbad.json\nunexpected.json",
		);
		expect(result.violations).toHaveLength(1);
		expect(result.violations[0]?.message).toContain("unexpected.json");
	});

	it("does not count a tool crash as a rejected invalid record", async () => {
		fakeCueOnPath("process.exit(2);");
		const { root, pkg } = dataModelPackage({ invalid: ["bad.json"] });
		await expect(vetCueConstraints(pkg, root)).rejects.toThrow("exited 2");
	});

	it("vets fixtures in sorted order", async () => {
		fakeCueOnPath("process.exit(1);");
		const { root, pkg } = dataModelPackage({
			valid: ["b.json", "a.json", "c.json"],
		});
		const result = await vetCueConstraints(pkg, root);
		const order = result.violations.map(
			(v) => String(v.message).match(/([abc])\.json/u)?.[1],
		);
		expect(order).toEqual(["a", "b", "c"]);
	});

	it("only considers JSON fixtures", async () => {
		fakeCueOnPath("process.exit(1);");
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		writeFileSync(
			join(pkg.dataModelsDir, "fixtures", "valid", "README.md"),
			"notes\n",
		);
		expect((await vetCueConstraints(pkg, root)).violations).toHaveLength(1);
	});

	it("passes a package with no fixture directories at all", async () => {
		fakeCueOnPath("process.exit(1);");
		const { root, pkg } = dataModelPackage({});
		expect((await vetCueConstraints(pkg, root)).ok).toBe(true);
	});

	it("vets valid fixtures even when there is no invalid directory", async () => {
		fakeCueOnPath("process.exit(1);");
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		expect((await vetCueConstraints(pkg, root)).violations).toHaveLength(1);
	});

	it("vets invalid fixtures even when there is no valid directory", async () => {
		fakeCueOnPath("process.exit(0);");
		const { root, pkg } = dataModelPackage({ invalid: ["bad.json"] });
		expect((await vetCueConstraints(pkg, root)).violations).toHaveLength(1);
	});

	it("derives the definition name from the schema filename", async () => {
		const log = tempDir("hobo-cue-log-");
		const logPath = join(log, "args.log");
		fakeCueOnPath(`
			require("node:fs").appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(argv) + "\\n");
			process.exit(0);
		`);
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		await vetCueConstraints(pkg, root);
		const { content } = await readFileStat(logPath);
		expect(content).toContain("#OrderLine");
	});

	it("freezes the result", async () => {
		fakeCueOnPath("process.exit(0);");
		const { root, pkg } = dataModelPackage({ valid: ["good.json"] });
		const result = await vetCueConstraints(pkg, root);
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.violations)).toBe(true);
	});
});

function result_constraint(result: {
	violations: readonly { constraint: string }[];
}): string | undefined {
	return result.violations[0]?.constraint;
}

describe("the file helpers", () => {
	it("reads a file's content and modification time together", async () => {
		const dir = tempDir();
		const path = join(dir, "note.txt");
		writeFileSync(path, "hello\n");
		const stat = await readFileStat(path);
		expect(stat.content).toBe("hello\n");
		expect(stat.mtimeMs).toBeGreaterThan(0);
	});

	it("rejects for a file that does not exist", async () => {
		await expect(readFileStat(join(tempDir(), "missing"))).rejects.toThrow();
	});

	it("runs its callback inside a fresh directory", async () => {
		const seen = await withTempDirectory("hobo-test-", async (dir) => dir);
		expect(seen).toContain("hobo-test-");
	});

	it("removes the directory afterwards", async () => {
		const seen = await withTempDirectory("hobo-test-", async (dir) => {
			writeFileSync(join(dir, "scratch"), "x");
			return dir;
		});
		expect(() => execFileSync("test", ["-d", seen])).toThrow();
	});

	it("removes the directory even when the callback throws", async () => {
		let captured = "";
		await expect(
			withTempDirectory("hobo-test-", async (dir) => {
				captured = dir;
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(() => execFileSync("test", ["-d", captured])).toThrow();
	});

	it("propagates the callback's own error rather than a cleanup one", async () => {
		await expect(
			withTempDirectory("hobo-test-", async () => {
				throw new Error("the real problem");
			}),
		).rejects.toThrow("the real problem");
	});

	it("returns whatever the callback returned", async () => {
		expect(await withTempDirectory("hobo-test-", async () => 42)).toBe(42);
	});
});
