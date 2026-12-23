import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { transpileBytes, writeFiles } from "@bytecodealliance/jco-transpile";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
	COMPONENT_MEDIA_TYPE,
	createRealComponentize,
	parseSourceDateEpoch,
	validateRealWasmComponent,
} from "../src/index.js";

const SOURCE_DATE_EPOCH = "2026-01-01T00:00:00.000Z";
const INTEGRATION_TIMEOUT = 300_000;

const real = await createRealComponentize();
const tempRoots: string[] = [];

async function callHealth(bytes: Uint8Array, root: string) {
	const { files, imports } = await transpileBytes(bytes, {
		name: "guest",
		instantiation: "async",
		wasiShim: false,
	});
	expect(imports).toEqual([]);
	await writeFiles(files, { baseDir: root });
	const { instantiate } = await import(
		pathToFileURL(join(root, "guest.js")).href
	);
	const guest = await instantiate(
		async (name: string) =>
			WebAssembly.compile(await readFile(join(root, name))),
		{},
	);
	return guest.health();
}

afterAll(async () => {
	for (const root of tempRoots) {
		await rm(root, { recursive: true, force: true });
	}
});

async function writeSourceRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "hobo-real-componentize-it-"));
	tempRoots.push(root);
	const entry = join(root, "src/service.ts");
	await mkdir(dirname(entry), { recursive: true });
	await writeFile(
		entry,
		'export function health() {\n\treturn "hello-bindle:ok";\n}\n',
		"utf8",
	);
	return root;
}

describe.skipIf(!real.available)(
	"real componentize integration (componentize-js)",
	() => {
		it(
			"componentizes a tiny source into a real component-model binary",
			async () => {
				const sourceRoot = await writeSourceRoot();
				const result = await real.componentize({
					sourceRoot,
					sourceDateEpoch: SOURCE_DATE_EPOCH,
				});
				const bytes = result.component.bytes;
				expect(result.component.metadata).toContain("componentize-qjs@0.6.2");
				expect(await callHealth(bytes, sourceRoot)).toBe("hello-bindle:ok");

				expect(Array.from(bytes.subarray(0, 4))).toEqual([
					0x00, 0x61, 0x73, 0x6d,
				]);
				expect(bytes[6]).toBe(0x01);
				expect(bytes[7]).toBe(0x00);

				const summary = validateRealWasmComponent(bytes);
				expect(summary.format).toBe("wasm-component");
				expect(summary.byteLength).toBe(bytes.byteLength);

				expect(result.component.mediaType).toBe(COMPONENT_MEDIA_TYPE);
				expect(result.component.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
				expect(result.oci.manifest.layers[0]?.digest).toBe(
					result.component.digest,
				);
			},
			INTEGRATION_TIMEOUT,
		);

		it.concurrent.each([
			[
				"literal",
				'export function health() { return "hello-bindle:ok"; }',
				"hello-bindle:ok",
			],
			[
				"computed",
				'const loaded = Date.now(); export function health() { return "service:" + (Date.now() - loaded); }',
				"service:0",
			],
			[
				"module-level clock",
				"const start = Date.now(); while (Date.now() < start + 5); const waited = Date.now() > start; export function health() { return String(waited); }",
				"true",
			],
		])(
			"builds identical %s component bytes from separate source folders",
			async (kind, source, expected) => {
				const build = async () => {
					const sourceRoot = await writeSourceRoot();
					await writeFile(join(sourceRoot, "src/service.ts"), source);
					const built = await real.componentize({
						sourceRoot,
						sourceDateEpoch: SOURCE_DATE_EPOCH,
					});
					return { ...built, sourceRoot };
				};
				const first = await build();
				const second = await build();

				expect(
					Buffer.compare(first.component.bytes, second.component.bytes),
				).toBe(0);
				expect(second.component.digest).toBe(first.component.digest);
				expect(second.component.metadata).toBe(first.component.metadata);
				expect(second.oci).toEqual(first.oci);
				expect(first.component.metadata.includes("componentize-qjs")).toBe(
					kind === "literal",
				);
				expect(await callHealth(first.component.bytes, first.sourceRoot)).toBe(
					expected,
				);
			},
			INTEGRATION_TIMEOUT,
		);

		it.concurrent.each(["crypto.randomUUID()", "Math.random()"])(
			"refuses to fix a module-level %s into the component",
			async (expression) => {
				const sourceRoot = await writeSourceRoot();
				await writeFile(
					join(sourceRoot, "src/service.ts"),
					`const value = ${expression}; export function health() { return String(value); }`,
				);
				await expect(
					real.componentize({
						sourceRoot,
						sourceDateEpoch: SOURCE_DATE_EPOCH,
					}),
				).rejects.toThrow("componentize.real.compile_failed");
			},
			INTEGRATION_TIMEOUT,
		);

		it(
			"keeps runtime random values changing in a component built from a symlinked temporary folder",
			async () => {
				const source =
					"export function health() { return [crypto.randomUUID(), crypto.randomUUID()].join(); }";
				const build = async (epoch: string) => {
					const sourceRoot = await writeSourceRoot();
					await writeFile(join(sourceRoot, "src/service.ts"), source);
					const { component } = await real.componentize({
						sourceRoot,
						sourceDateEpoch: parseSourceDateEpoch(epoch),
					});
					return { component, sourceRoot };
				};
				const direct = await build("9999-12-31");
				const link = join(direct.sourceRoot, "linked-tmp");
				await symlink(tmpdir(), link);
				vi.stubEnv("TMPDIR", link);
				const linked = await build("9999-12-31").finally(() =>
					vi.unstubAllEnvs(),
				);
				expect(linked.component.digest).toBe(direct.component.digest);

				const health: string = await callHealth(
					direct.component.bytes,
					direct.sourceRoot,
				);
				const [first, second] = health.split(",");
				expect(first).toMatch(/^[0-9a-f-]{36}$/);
				expect(second).not.toBe(first);
			},
			INTEGRATION_TIMEOUT,
		);
	},
);
