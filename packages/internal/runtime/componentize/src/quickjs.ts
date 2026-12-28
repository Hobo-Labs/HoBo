import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pinSnapshotInputs, type SnapshotInputs } from "./snapshot-inputs.js";

const QUICKJS_SPECIFIER = "componentize-qjs";
const WASM_HEADER = Buffer.from("0061736d01000000", "hex");

export const QUICKJS_ENGINE = "componentize-qjs@0.7.0";

const LINUX_RUNTIME = {
	byteLength: 971_096,
	sha256: "ca5dc6bb93563ab64d88f387fe9b6301a5d827ceff2e3015461afde64b7629f2",
};
const WINDOWS_RUNTIME = {
	byteLength: 971_315,
	sha256: "f576b09fc2a0637d2c722bef2fe3da75a4ec621345cb078ace490c8c77923572",
};
const EMBEDDED_SYNC_SIZE_RUNTIMES = new Map([
	["linux-x64", LINUX_RUNTIME],
	["linux-arm64", LINUX_RUNTIME],
	["win32-x64", WINDOWS_RUNTIME],
	["win32-arm64", WINDOWS_RUNTIME],
	[
		"darwin-arm64",
		{
			byteLength: 971_125,
			sha256:
				"6a6e86838dcadf9d51581ea32b6f89f8dbe6e6cc3a3986634187717806b8d4d6",
		},
	],
	[
		"darwin-x64",
		{
			byteLength: 971_131,
			sha256:
				"1f362ad726a120984f6e630f5eee8171ab859d3f8404e48ff65c96bd1fdd05fa",
		},
	],
]);

export interface QuickJsInput {
	readonly witPath: string;
	readonly worldName: string;
	readonly source: string;
	readonly snapshot: SnapshotInputs;
}

export interface QuickJs {
	readonly compile: (input: QuickJsInput) => Promise<Uint8Array>;
}

export async function loadQuickJs(): Promise<QuickJs | undefined> {
	const module: typeof import("componentize-qjs") | undefined = await import(
		QUICKJS_SPECIFIER
	).catch(() => undefined);
	const runtime = module && (await embeddedRuntime());
	if (!runtime) return undefined;
	return {
		compile: async ({ witPath, worldName, source, snapshot }) => {
			const { component } = await module.componentize({
				witPath,
				world: worldName,
				jsSource: source,
				stubWasi: true,
				runtimeBytes: Buffer.from(pinSnapshotInputs(runtime, snapshot)),
			});
			return component;
		},
	};
}

async function embeddedRuntime(): Promise<Uint8Array | undefined> {
	const host = `${process.platform}-${process.arch}`;
	const pin = EMBEDDED_SYNC_SIZE_RUNTIMES.get(host);
	if (!pin) return undefined;
	for (const path of bindingPaths(host)) {
		const binding = await readFile(path);
		for (
			let start = binding.indexOf(WASM_HEADER);
			start >= 0;
			start = binding.indexOf(WASM_HEADER, start + 1)
		) {
			const candidate = binding.subarray(start, start + pin.byteLength);
			if (createHash("sha256").update(candidate).digest("hex") === pin.sha256)
				return candidate;
		}
	}
	return undefined;
}

function bindingPaths(host: string): readonly string[] {
	const require = createRequire(import.meta.url);
	const fromQuickJs = createRequire(require.resolve(QUICKJS_SPECIFIER));
	const manifest: { optionalDependencies?: Record<string, string> } =
		fromQuickJs("./package.json");
	return Object.keys(manifest.optionalDependencies ?? {})
		.filter((name) => name.includes(host))
		.flatMap((name) => {
			try {
				return [fromQuickJs.resolve(name)];
			} catch {
				return [];
			}
		});
}
