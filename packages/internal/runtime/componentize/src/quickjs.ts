import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pinSnapshotInputs } from "./snapshot-inputs.js";

const QUICKJS_SPECIFIER = "componentize-qjs";
const WASM_HEADER = Buffer.from("0061736d01000000", "hex");

export const QUICKJS_ENGINE = "componentize-qjs@0.6.2";

const LINUX_RUNTIME = {
	byteLength: 947_227,
	sha256: "89d21588d64a3aac92456e10e9e877a89545a20046d3f337d2cc9a99cefd79c9",
};
const WINDOWS_RUNTIME = {
	byteLength: 947_431,
	sha256: "6a188bb2962dad40aade06dfc6797f81363185e7252f13dea5714be9d55c81c8",
};
const EMBEDDED_SYNC_SIZE_RUNTIMES = new Map([
	["linux-x64", LINUX_RUNTIME],
	["linux-arm64", LINUX_RUNTIME],
	["win32-x64", WINDOWS_RUNTIME],
	["win32-arm64", WINDOWS_RUNTIME],
	[
		"darwin-arm64",
		{
			byteLength: 947_160,
			sha256:
				"b96a6b4b11c32cbe858c7f792ce74355b467f9b5fc344b3e70b17f11d0b71e39",
		},
	],
	[
		"darwin-x64",
		{
			byteLength: 947_160,
			sha256:
				"9a1c0e116289f11d8864368ba4e02a49ae69e6a6819330149b7ed3b5256adb02",
		},
	],
]);

export interface QuickJsInput {
	readonly witPath: string;
	readonly worldName: string;
	readonly source: string;
	readonly clockSeconds: number;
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
		compile: async ({ witPath, worldName, source, clockSeconds }) => {
			const { component } = await module.componentize({
				witPath,
				world: worldName,
				jsSource: source,
				stubWasi: true,
				runtimeBytes: Buffer.from(
					pinSnapshotInputs(runtime, BigInt(clockSeconds)),
				),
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
