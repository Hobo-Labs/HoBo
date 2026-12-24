import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { typescriptLoaderFile } from "../src/typescript-loader-file.js";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

async function project(files: Record<string, string>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "hobo-ts-loader-"));
	dirs.push(dir);
	await writeFile(join(dir, "package.json"), '{ "type": "module" }\n');
	for (const [name, source] of Object.entries(files))
		await writeFile(join(dir, name), source);
	return dir;
}

describe("the CLI's TypeScript loader", () => {
	it("runs enums, parameter properties and .js specifiers of .ts files", async () => {
		const dir = await project({
			"shape.ts":
				"export enum Kind { Web = 'web' }\nexport class Box { constructor(readonly kind: Kind) {} }\n",
			"main.ts":
				"import { Box, Kind } from './shape.js';\nconst box: Box = new Box(Kind.Web);\nconsole.log(box.kind);\n",
		});
		const run = spawnSync(
			process.execPath,
			["--import", typescriptLoaderFile(), join(dir, "main.ts")],
			{ encoding: "utf8" },
		);
		expect(run.stderr).toBe("");
		expect(run.stdout).toBe("web\n");
	});

	it("loads a module again under a query that names a fresh instance", async () => {
		const dir = await project({
			"count.ts": "export const loaded: number = Date.now() + Math.random();\n",
			"main.ts": [
				"const url = new URL('./count.ts', import.meta.url).href;",
				"const first = await import(`${url}?hobo-import=1`);",
				"const second = await import(`${url}?hobo-import=2`);",
				"console.log(first.loaded === second.loaded ? 'same' : 'fresh');",
			].join("\n"),
		});
		const run = spawnSync(
			process.execPath,
			["--import", typescriptLoaderFile(), join(dir, "main.ts")],
			{ encoding: "utf8" },
		);
		expect(run.stderr).toBe("");
		expect(run.stdout).toBe("fresh\n");
	});

	it.each([
		["mjs", "terms.mjs", "./terms.mjs", "export default "],
		["ts", "terms.ts", "./terms.js", "export default "],
		["mjs", "terms.cjs", "./terms.cjs", "module.exports = "],
		["mjs", "terms.mjs", "#terms", "export default "],
	])(
		"rereads what a current .%s module imports from %s as %s",
		async (extension, terms, specifier, exporting) => {
			const dir = await project({
				[terms]: `${exporting}'accepted';\n`,
				[`entry.${extension}`]: `export { default } from '${specifier}';\n`,
				"main.ts": [
					"import { writeFileSync } from 'node:fs';",
					`import { importCurrentModule } from ${JSON.stringify(new URL("../src/current-module-import.ts", import.meta.url).href)};`,
					"const path = (name: string) => new URL(name, import.meta.url).pathname;",
					`const terms = async () => (await importCurrentModule(path('./entry.${extension}')) as { default: string }).default;`,
					"const before = await terms();",
					`writeFileSync(path('./${terms}'), "${exporting}'changed';\\n");`,
					"console.log(before, await terms());",
				].join("\n"),
			});
			await writeFile(
				join(dir, "package.json"),
				'{ "type": "module", "imports": { "#terms": "./terms.mjs" } }\n',
			);
			const run = spawnSync(
				process.execPath,
				["--import", typescriptLoaderFile(), join(dir, "main.ts")],
				{ encoding: "utf8" },
			);
			expect(run.stderr).toBe("");
			expect(run.stdout).toBe("accepted changed\n");
		},
	);

	it("rereads a current CommonJS entry module", async () => {
		const dir = await project({
			"entry.cjs": "module.exports = 'accepted';\n",
			"main.ts": [
				"import { writeFileSync } from 'node:fs';",
				`import { importCurrentModule } from ${JSON.stringify(new URL("../src/current-module-import.ts", import.meta.url).href)};`,
				"const entry = new URL('./entry.cjs', import.meta.url).pathname;",
				"const terms = async () => (await importCurrentModule(entry) as { default: string }).default;",
				"const before = await terms();",
				"writeFileSync(entry, \"module.exports = 'changed';\\n\");",
				"console.log(before, await terms());",
			].join("\n"),
		});
		const run = spawnSync(
			process.execPath,
			["--import", typescriptLoaderFile(), join(dir, "main.ts")],
			{ encoding: "utf8" },
		);
		expect(run.stderr).toBe("");
		expect(run.stdout).toBe("accepted changed\n");
	});
});
