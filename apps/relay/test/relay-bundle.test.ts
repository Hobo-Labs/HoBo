import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoPath } from "@hobo/repo-root";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const api = new URL("../api/", import.meta.url);
const entries = readdirSync(api)
	.filter((name) => name.endsWith(".ts"))
	.map((name) => fileURLToPath(new URL(name, api)));

async function reachedPackages() {
	const imported = new Set<string>();
	const result = await build({
		entryPoints: entries,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node24",
		write: false,
		outdir: "out",
		metafile: true,
		logLevel: "silent",
		plugins: [
			{
				name: "record-bare-imports",
				setup(bundle) {
					bundle.onResolve({ filter: /^[^./]/ }, (args) => {
						if (!args.path.startsWith("node:")) {
							const [scope = "", name = ""] = args.path.split("/");
							imported.add(scope.startsWith("@") ? `${scope}/${name}` : scope);
						}
						return undefined;
					});
				},
			},
		],
	});
	return { imported, inputs: Object.keys(result.metafile.inputs) };
}

describe("the hosted relay's bundle", () => {
	it("resolves Node types when Vercel compiles the entry points from a temporary project", ({
		onTestFinished,
	}) => {
		const directory = mkdtempSync(join(tmpdir(), "relay-build-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const project = join(directory, "tsconfig.json");
		writeFileSync(
			project,
			JSON.stringify({
				extends: fileURLToPath(new URL("../tsconfig.json", api)),
				files: entries,
				include: [],
				exclude: [],
			}),
		);
		const result = spawnSync(
			process.execPath,
			[
				repoPath(import.meta.url, "node_modules/tsrs/bin/tsrs"),
				"--project",
				project,
				"--noEmit",
			],
			{ encoding: "utf8", timeout: 50_000 },
		);
		expect(result.error).toBeUndefined();
		expect(result.status, result.stdout + result.stderr).toBe(0);
	}, 60_000);

	it("reaches no PostgreSQL client, no Neon function and no data-postgres engine", async () => {
		const { imported, inputs } = await reachedPackages();
		expect(imported).toContain("@hobo/ci-gh-actions");
		expect(imported).toContain("@vercel/queue");
		for (const name of [
			"pg",
			"pg-pool",
			"@neon/functions",
			"@neondatabase/serverless",
			"@hobo/data-postgres",
			"drizzle-orm",
		])
			expect([...imported], name).not.toContain(name);
		expect(
			inputs.filter((input) =>
				/(?:^|\/)(?:pg|pg-pool|data-postgres|@neon)\//u.test(input),
			),
		).toEqual([]);
	}, 60_000);
});
