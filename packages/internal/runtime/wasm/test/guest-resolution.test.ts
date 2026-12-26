import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
	componentizePrivateGuest,
	defaultHoboHome,
	resolvePrivateWasmGuest,
} from "../src/sandbox.js";

function project(...files: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-wasm-"));
	for (const file of files) {
		const path = join(dir, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "export const app = {};\n");
	}
	return dir;
}

const resolve = (projectDir: string, modulePath?: string) =>
	resolvePrivateWasmGuest({
		projectDir,
		resourceName: "api",
		...(modulePath !== undefined ? { modulePath } : undefined),
	});

describe("an explicit module path", () => {
	it("is used when it exists", () => {
		const dir = project("custom/entry.ts");
		expect(resolve(dir, "custom/entry.ts").appModulePath).toBe(
			join(dir, "custom/entry.ts"),
		);
	});

	it("beats a prebuilt wasm, because the caller said so", () => {
		const dir = project("custom/entry.ts", "dist/wasm/api.wasm");
		const resolved = resolve(dir, "custom/entry.ts");
		expect(resolved.appModulePath).toBe(join(dir, "custom/entry.ts"));
		expect(resolved.wasmPath).toBeNull();
	});

	it("accepts an absolute path", () => {
		const dir = project("custom/entry.ts");
		expect(resolve(dir, join(dir, "custom/entry.ts")).appModulePath).toBe(
			join(dir, "custom/entry.ts"),
		);
	});

	it("throws when it does not exist", () => {
		expect(() => resolve(project(), "custom/missing.ts")).toThrow(
			/modulePath not found/u,
		);
	});

	it("names the resource and the path in the error", () => {
		expect(() => resolve(project(), "custom/missing.ts")).toThrow(
			/resource 'api'/u,
		);
	});

	it("is ignored when empty, falling through to inference", () => {
		const dir = project("src/api.ts");
		expect(resolve(dir, "").appModulePath).toBe(join(dir, "src/api.ts"));
	});
});

describe("a prebuilt component", () => {
	it("is found under dist/wasm", () => {
		const dir = project("dist/wasm/api.wasm");
		expect(resolve(dir).wasmPath).toBe(join(dir, "dist/wasm/api.wasm"));
	});

	it("is found under src/wasm", () => {
		const dir = project("src/wasm/api.wasm");
		expect(resolve(dir).wasmPath).toBe(join(dir, "src/wasm/api.wasm"));
	});

	it("prefers dist over src", () => {
		const dir = project("src/wasm/api.wasm", "dist/wasm/api.wasm");
		expect(resolve(dir).wasmPath).toBe(join(dir, "dist/wasm/api.wasm"));
	});

	it("beats a source module, since it is already compiled", () => {
		const dir = project("dist/wasm/api.wasm", "src/api.ts");
		const resolved = resolve(dir);
		expect(resolved.wasmPath).toBeTruthy();
		expect(resolved.appModulePath).toBeNull();
	});

	it("beats a hand-written guest", () => {
		const dir = project("dist/wasm/api.wasm", "src/wasm/api-guest.mjs");
		const resolved = resolve(dir);
		expect(resolved.wasmPath).toBeTruthy();
		expect(resolved.guestSourcePath).toBeNull();
	});

	it("is not found under another resource's name", () => {
		expect(resolve(project("dist/wasm/other.wasm")).wasmPath).toBeNull();
	});
});

describe("a hand-written guest", () => {
	it.each(["src/wasm/api-guest.mjs", "src/wasm/api-guest.js"])(
		"is found at %s",
		(file) => {
			const dir = project(file);
			expect(resolve(dir).guestSourcePath).toBe(join(dir, file));
		},
	);

	it("prefers the .mjs spelling", () => {
		const dir = project("src/wasm/api-guest.js", "src/wasm/api-guest.mjs");
		expect(resolve(dir).guestSourcePath).toBe(
			join(dir, "src/wasm/api-guest.mjs"),
		);
	});

	it("is reported alongside an app module rather than instead of it", () => {
		const dir = project("src/wasm/api-guest.mjs", "src/api.ts");
		const resolved = resolve(dir);
		expect(resolved.guestSourcePath).toBeTruthy();
		expect(resolved.appModulePath).toBeTruthy();
	});
});

describe("the app module search", () => {
	it.each([
		"src/api.ts",
		"src/api.tsx",
		"src/api.mts",
		"src/api.js",
		"src/api.mjs",
		"src/api/index.ts",
		"src/api/index.tsx",
		"src/api/index.js",
		"src/api/index.mjs",
		"dist/api.js",
		"dist/api.mjs",
		"dist/api/index.js",
	])("finds %s", (file) => {
		const dir = project(file);
		expect(resolve(dir).appModulePath).toBe(join(dir, file));
	});

	it("prefers src/<name>.ts over every later candidate", () => {
		const dir = project("dist/api.js", "src/api/index.ts", "src/api.ts");
		expect(resolve(dir).appModulePath).toBe(join(dir, "src/api.ts"));
	});

	it("prefers a flat module over an index file", () => {
		const dir = project("src/api/index.ts", "src/api.js");
		expect(resolve(dir).appModulePath).toBe(join(dir, "src/api.js"));
	});

	it("prefers src over dist for a source module", () => {
		const dir = project("dist/api.js", "src/api.js");
		expect(resolve(dir).appModulePath).toBe(join(dir, "src/api.js"));
	});

	it("reports nothing found rather than throwing", () => {
		const resolved = resolve(project());
		expect(resolved.appModulePath).toBeNull();
		expect(resolved.wasmPath).toBeNull();
		expect(resolved.guestSourcePath).toBeNull();
	});

	it("carries the resource name and project dir through regardless", () => {
		const dir = project();
		const resolved = resolve(dir);
		expect(resolved.resourceName).toBe("api");
		expect(resolved.projectDir).toBe(dir);
	});
});

describe("componentizing a private guest", () => {
	function stagedGuest(source: string): string {
		const path = join(
			mkdtempSync(join(tmpdir(), "hobo-wasm-stage-")),
			"guest.mjs",
		);
		writeFileSync(path, source);
		return path;
	}

	function countingJco() {
		const dir = mkdtempSync(join(tmpdir(), "hobo-wasm-jco-"));
		const log = join(dir, "runs.log");
		const bin = join(dir, "jco.mjs");
		writeFileSync(
			bin,
			[
				'import { appendFileSync, writeFileSync } from "node:fs";',
				'const out = process.argv.find((arg) => arg.startsWith("--out=")).slice("--out=".length);',
				'writeFileSync(out, "wasm");',
				`appendFileSync(${JSON.stringify(log)}, "run\\n");`,
			].join("\n"),
		);
		return {
			bin,
			runs: () =>
				existsSync(log) ? readFileSync(log, "utf8").split("\n").length - 1 : 0,
		};
	}

	it("reuses the component for identical guest bytes staged at a new path", async () => {
		const hoboHome = mkdtempSync(join(tmpdir(), "hobo-wasm-home-"));
		const jco = countingJco();
		const source = "export const app = {};\n";
		const first = await componentizePrivateGuest({
			resourceName: "api",
			guestSourcePath: stagedGuest(source),
			hoboHome,
			jcoBin: jco.bin,
		});
		const second = await componentizePrivateGuest({
			resourceName: "api",
			guestSourcePath: stagedGuest(source),
			hoboHome,
			jcoBin: jco.bin,
		});
		expect(second.workDir).toBe(first.workDir);
		expect(jco.runs()).toBe(1);
	});

	it("rebuilds if another writer removes the marker during a cache read", async () => {
		const jco = countingJco();
		const options = {
			resourceName: "api",
			hoboHome: dirname(jco.bin),
			guestSourcePath: stagedGuest("export default 1;"),
			jcoBin: jco.bin,
		};
		try {
			const { workDir } = await componentizePrivateGuest(options);
			const marker = join(workDir, ".componentize-ok");
			const read = fs.readFileSync;
			const probe = vi
				.spyOn(fs, "readFileSync")
				.mockImplementation((file, encoding) => {
					if (file === marker && existsSync(marker)) rmSync(marker);
					return read(file, encoding);
				});
			syncBuiltinESMExports();
			try {
				await componentizePrivateGuest(options);
			} finally {
				probe.mockRestore();
				syncBuiltinESMExports();
			}
			await componentizePrivateGuest(options);
			expect(jco.runs()).toBe(2);
		} finally {
			rmSync(options.hoboHome, { recursive: true, force: true });
			rmSync(dirname(options.guestSourcePath), {
				recursive: true,
				force: true,
			});
		}
	});

	it("shares concurrent builds and evicts failed jobs before retry", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "hobo-same-guest-"));
		const jco = countingJco();
		try {
			const options = {
				workDir,
				resourceName: "api",
				guestSourcePath: stagedGuest("export default 1;"),
				jcoBin: jco.bin,
			};
			const [a, b] = await Promise.all([
				componentizePrivateGuest(options),
				componentizePrivateGuest(options),
			]);
			expect(a).toEqual(b);
			expect(jco.runs()).toBe(1);
			const original = readFileSync(jco.bin);
			writeFileSync(jco.bin, "process.exit(1)");
			const results = await Promise.allSettled([
				componentizePrivateGuest(options),
				componentizePrivateGuest(options),
			]);
			expect(results.map((result) => result.status)).toEqual([
				"rejected",
				"rejected",
			]);
			writeFileSync(jco.bin, original);
			await componentizePrivateGuest(options);
			expect(jco.runs()).toBe(2);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	it("restores a changed cached source without recompiling the guest", async () => {
		const jco = countingJco();
		const source = "export default 1;";
		const options = {
			resourceName: "api",
			guestSourcePath: stagedGuest(source),
			workDir: mkdtempSync(join(tmpdir(), "hobo-fixed-work-")),
			jcoBin: jco.bin,
		};
		const first = await componentizePrivateGuest(options);
		writeFileSync(first.guestSourcePath, "export default 2;");
		const hit = await componentizePrivateGuest(options);
		expect(readFileSync(hit.guestSourcePath, "utf8")).toBe(source);
		expect(jco.runs()).toBe(1);
	});

	it("rebuilds an overwritten component with unchanged size and timestamp", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "hobo-build-digest-"));
		try {
			const jcoBin = join(workDir, "jco.mjs");
			const guestSourcePath = join(workDir, "source.mjs");
			const log = join(workDir, "runs.log");
			writeFileSync(guestSourcePath, "export default 1;");
			writeFileSync(
				jcoBin,
				[
					'import { appendFileSync, utimesSync, writeFileSync } from "node:fs";',
					'const out = process.argv.find((arg) => arg.startsWith("--out=")).slice(6);',
					'writeFileSync(out, "wasm");',
					"utimesSync(out, 100, 100);",
					`appendFileSync(${JSON.stringify(log)}, "x");`,
				].join("\n"),
			);
			const options = { resourceName: "api", guestSourcePath, workDir, jcoBin };
			const { wasmPath } = await componentizePrivateGuest(options);
			const before = statSync(wasmPath, { bigint: true });
			writeFileSync(wasmPath, "oops");
			utimesSync(wasmPath, 100, 100);
			const after = statSync(wasmPath, { bigint: true });
			expect(after.size).toBe(before.size);
			expect(after.mtimeNs).toBe(before.mtimeNs);
			await componentizePrivateGuest(options);
			expect(readFileSync(wasmPath, "utf8")).toBe("wasm");
			expect(readFileSync(log, "utf8")).toBe("xx");
			await componentizePrivateGuest(options);
			expect(readFileSync(log, "utf8")).toBe("xx");
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	it("compiles its own guest when two builds share a work directory", async () => {
		const workDir = mkdtempSync(join(tmpdir(), "hobo-build-race-"));
		try {
			const bin = join(workDir, "jco.mjs");
			const firstSource = join(workDir, "source-1.mjs");
			const secondSource = join(workDir, "source-2.mjs");
			writeFileSync(firstSource, "export default 1;");
			writeFileSync(secondSource, "export default 2;");
			writeFileSync(
				bin,
				[
					'import { copyFileSync } from "node:fs";',
					'const out = process.argv.find((arg) => arg.startsWith("--out=")).slice(6);',
					"copyFileSync(process.argv.at(-1), out);",
				].join("\n"),
			);
			const options = {
				resourceName: "api",
				workDir,
				jcoBin: bin,
				guestSourcePath: firstSource,
			};
			let other: ReturnType<typeof componentizePrivateGuest> | undefined;
			await componentizePrivateGuest({
				...options,
				emitProgress(message) {
					if (message.includes("componentizing private")) {
						other = componentizePrivateGuest({
							...options,
							guestSourcePath: secondSource,
						});
					}
				},
			});
			expect(other).toBeDefined();
			await other;
			const again = await componentizePrivateGuest(options);
			expect(readFileSync(again.wasmPath, "utf8")).toBe("export default 1;");
			expect(readFileSync(again.guestSourcePath, "utf8")).toBe(
				"export default 1;",
			);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	});

	it("invalidates a fixed work directory when the guest or compiler changes", async () => {
		const jco = countingJco();
		const guestSourcePath = stagedGuest("export default 1;");
		const options = {
			resourceName: "api",
			guestSourcePath,
			workDir: mkdtempSync(join(tmpdir(), "hobo-fixed-work-")),
			jcoBin: jco.bin,
		};
		await componentizePrivateGuest(options);
		await componentizePrivateGuest(options);
		expect(jco.runs()).toBe(1);
		writeFileSync(guestSourcePath, "export default 2;");
		await componentizePrivateGuest(options);
		expect(jco.runs()).toBe(2);
		writeFileSync(jco.bin, `${readFileSync(jco.bin, "utf8")}\n`);
		await componentizePrivateGuest(options);
		expect(jco.runs()).toBe(3);
		writeFileSync(join(options.workDir, "guest.wasm"), "");
		await componentizePrivateGuest(options);
		expect(jco.runs()).toBe(4);
		writeFileSync(jco.bin, "");
		await expect(componentizePrivateGuest(options)).rejects.toThrow(
			"produced no wasm",
		);
		expect(existsSync(join(options.workDir, ".componentize-ok"))).toBe(false);
	});
	it("componentizes again when the guest bytes change", async () => {
		const hoboHome = mkdtempSync(join(tmpdir(), "hobo-wasm-home-"));
		const jco = countingJco();
		const first = await componentizePrivateGuest({
			resourceName: "api",
			guestSourcePath: stagedGuest("export const app = 1;\n"),
			hoboHome,
			jcoBin: jco.bin,
		});
		const second = await componentizePrivateGuest({
			resourceName: "api",
			guestSourcePath: stagedGuest("export const app = 2;\n"),
			hoboHome,
			jcoBin: jco.bin,
		});
		expect(second.workDir).not.toBe(first.workDir);
		expect(jco.runs()).toBe(2);
	});
});

describe("defaultHoboHome", () => {
	it("prefers HOBO_HOME when set", () => {
		expect(defaultHoboHome({ HOBO_HOME: "/custom/home" })).toBe("/custom/home");
	});

	it("falls back to a dotfile under the user's home", () => {
		expect(defaultHoboHome({})).toMatch(/\.hobo$/u);
	});

	it("ignores an empty HOBO_HOME rather than returning an empty path", () => {
		expect(defaultHoboHome({ HOBO_HOME: "" })).toMatch(/\.hobo$/u);
	});

	it("follows the one rule: a leading ~ is the user's home and a relative path is refused", () => {
		expect(defaultHoboHome({ HOBO_HOME: "~/state", HOME: "/home/a" })).toBe(
			process.platform === "win32"
				? defaultHoboHome({ HOBO_HOME: "~/state" })
				: "/home/a/state",
		);
		expect(() => defaultHoboHome({ HOBO_HOME: "state" })).toThrow(
			/HOBO_HOME must be an absolute path/u,
		);
	});
});
