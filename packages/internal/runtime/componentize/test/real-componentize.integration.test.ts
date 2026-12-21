import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { transpileBytes, writeFiles } from "@bytecodealliance/jco-transpile";
import { afterAll, describe, expect, it } from "vitest";

import {
	COMPONENT_MEDIA_TYPE,
	createRealComponentize,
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

		it(
			"keeps computed health exports on the import-free StarlingMonkey path",
			async () => {
				const sourceRoot = await writeSourceRoot();
				await writeFile(
					join(sourceRoot, "src/service.ts"),
					'const prefix = "service"; export function health() { return prefix + ":ok"; }',
				);
				const { component } = await real.componentize({
					sourceRoot,
					sourceDateEpoch: SOURCE_DATE_EPOCH,
				});
				expect(component.metadata).not.toContain("componentize-qjs");
				expect(await callHealth(component.bytes, sourceRoot)).toBe(
					"service:ok",
				);
			},
			INTEGRATION_TIMEOUT,
		);

		it(
			"inputs contract is stable across two runs with the same sourceDateEpoch",
			async () => {
				const sourceRoot = await writeSourceRoot();
				const first = await real.componentize({
					sourceRoot,
					sourceDateEpoch: SOURCE_DATE_EPOCH,
				});
				const second = await real.componentize({
					sourceRoot,
					sourceDateEpoch: SOURCE_DATE_EPOCH,
				});

				expect(second.component.metadata).toBe(first.component.metadata);
				expect(first.component.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
				expect(second.component.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
				expect(first.oci.manifest.layers[0]?.digest).toBe(
					first.component.digest,
				);
				expect(second.oci.manifest.layers[0]?.digest).toBe(
					second.component.digest,
				);
			},
			INTEGRATION_TIMEOUT,
		);
	},
);
