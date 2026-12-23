import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JsonValue } from "@hobo/core";
import {
	buildOciDescriptor,
	COMPONENT_MEDIA_TYPE,
	PINNED_TOOLCHAIN,
	type WasmComponentArtifact,
	type WasmOciDescriptor,
} from "./componentize.js";
import { loadQuickJs, QUICKJS_ENGINE } from "./quickjs.js";
import type { SnapshotInputs } from "./snapshot-inputs.js";
import {
	type SourceDateEpoch,
	sourceDateEpochToUnixSeconds,
} from "./source-date-epoch.js";
import {
	COMPONENTIZE_JS_SPECIFIER,
	compileStarlingMonkey,
} from "./starling-monkey.js";

const REAL_CONTRACT_SCHEMA = "hobo.componentize.real/v1";
const DEFAULT_ENTRY = "src/service.ts";
const DEFAULT_WORLD_NAME = "hello-bindle";
const DEFAULT_WIT_WORLD = "hobo:examples/hello-bindle@0.1.0";
const DEFAULT_WIT_SOURCE = `package hobo:examples@0.1.0;

world hello-bindle {
  export health: func() -> string;
}
`;
const LITERAL_HEALTH =
	/^\s*export\s+function\s+health\s*\(\s*\)\s*\{\s*return[ \t]+(?:"[^"\\\r\n]*"|'[^'\\\r\n]*')\s*;?\s*\}\s*;?\s*$/u;
const DISABLED_FEATURES = Object.freeze([
	"random",
	"clocks",
	"stdio",
	"http",
] as const);

const MAX_CLOCK_SECONDS = 9_223_000_000;

export const REAL_COMPONENT_MIN_BYTES = 1024;

export class ComponentizeToolchainError extends Error {
	readonly code = "componentize.toolchain_unavailable";
	readonly remediation: string;

	constructor(cause?: string) {
		const detail = cause ? ` (${cause})` : "";
		super(
			`componentize.toolchain_unavailable: ${COMPONENTIZE_JS_SPECIFIER}@${PINNED_TOOLCHAIN.componentizeJs} is not importable${detail}`,
		);
		this.name = "ComponentizeToolchainError";
		this.remediation =
			`Install the pinned toolchain (${COMPONENTIZE_JS_SPECIFIER}@${PINNED_TOOLCHAIN.componentizeJs}) ` +
			"and build again; there is no synthetic fallback.";
	}
}

export type RealComponentizeImpl = (
	sourcePath: string,
	opts: {
		readonly witPath: string;
		readonly witSource: string;
		readonly worldName: string;
		readonly disableFeatures: readonly string[];
		readonly env: Readonly<Record<string, string>>;
	},
) => Promise<{ component: Uint8Array }>;

export interface RealComponentizeOptions {
	componentizeImpl?: RealComponentizeImpl;
	importModule?: () => Promise<JsonValue>;
	entry?: string;
	wit?: {
		readonly source: string;
		readonly worldName: string;
		readonly witWorld: string;
	};
}

export interface RealComponentizeInput {
	readonly sourceRoot: string;
	readonly sourceDateEpoch: SourceDateEpoch;
}

export interface RealComponentizeResult {
	readonly component: WasmComponentArtifact;
	readonly oci: WasmOciDescriptor;
}

export interface RealComponentize {
	readonly available: boolean;
	readonly componentize: (
		input: RealComponentizeInput,
	) => Promise<RealComponentizeResult>;
}

export async function createRealComponentize(
	options: RealComponentizeOptions = {},
): Promise<RealComponentize> {
	if (options.componentizeImpl) {
		const impl = options.componentizeImpl;
		return {
			available: true,
			componentize: (input) => runRealComponentize(impl, input, options),
		};
	}

	const probe = await probeToolchain(options.importModule);
	if (!probe.ok) {
		const error = new ComponentizeToolchainError(probe.cause);
		return {
			available: false,
			componentize: async () => {
				throw error;
			},
		};
	}

	return {
		available: true,
		componentize: (input) => runRealComponentize(probe.impl, input, options),
	};
}

export interface RealWasmComponentSummary {
	readonly format: "wasm-component";
	readonly layer: 1;
	readonly byteLength: number;
}

export function validateRealWasmComponent(
	bytes: Uint8Array,
): RealWasmComponentSummary {
	if (
		bytes.byteLength < 8 ||
		bytes[0] !== 0x00 ||
		bytes[1] !== 0x61 ||
		bytes[2] !== 0x73 ||
		bytes[3] !== 0x6d
	) {
		throw new Error("componentize.real.invalid_magic: not a wasm binary");
	}
	if (bytes[6] !== 0x01 || bytes[7] !== 0x00) {
		throw new Error(
			"componentize.real.not_a_component: layer bytes are not component-model (core module or synthetic contract envelope)",
		);
	}
	if (bytes.byteLength <= REAL_COMPONENT_MIN_BYTES) {
		throw new Error(
			`componentize.real.below_synthetic_floor: ${bytes.byteLength} bytes <= ${REAL_COMPONENT_MIN_BYTES}`,
		);
	}
	return Object.freeze({
		format: "wasm-component",
		layer: 1,
		byteLength: bytes.byteLength,
	});
}

type ToolchainProbe =
	| { readonly ok: true; readonly impl: RealComponentizeImpl }
	| { readonly ok: false; readonly cause: string };

async function probeToolchain(
	importModule?: () => Promise<JsonValue>,
): Promise<ToolchainProbe> {
	try {
		const module = await (importModule
			? importModule()
			: import(COMPONENTIZE_JS_SPECIFIER));
		// SAFETY: `const componentize = (module as { componentize?: unknown }).componentize;` is required at this I/O or test boundary.
		const componentize = (module as { componentize?: unknown }).componentize;
		if (!(componentize instanceof Function)) {
			return {
				ok: false,
				cause: "module does not export a componentize function",
			};
		}
		const impl: RealComponentizeImpl = async (sourcePath, opts) => {
			// SAFETY: `const output = (await componentize({` is required at this I/O or test boundary.
			const output = (await componentize({
				sourcePath,
				witWorld: opts.witSource,
				worldName: opts.worldName,
				disableFeatures: [...opts.disableFeatures],
				env: { ...opts.env },
			})) as { component: Uint8Array };
			const component = parseComponentBytes(output);
			validateRealWasmComponent(component);
			return { component };
		};
		return { ok: true, impl };
	} catch (error) {
		return {
			ok: false,
			cause: error instanceof Error ? error.message : String(error),
		};
	}
}

async function runRealComponentize(
	impl: RealComponentizeImpl,
	input: RealComponentizeInput,
	options: RealComponentizeOptions,
): Promise<RealComponentizeResult> {
	const epochSeconds = sourceDateEpochToUnixSeconds(input.sourceDateEpoch);
	const entry = options.entry ?? DEFAULT_ENTRY;
	const wit = options.wit ?? {
		source: DEFAULT_WIT_SOURCE,
		worldName: DEFAULT_WORLD_NAME,
		witWorld: DEFAULT_WIT_WORLD,
	};

	const entryPath = join(input.sourceRoot, entry);
	let source: string;
	try {
		source = await readFile(entryPath, "utf8");
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error);
		throw new Error(`componentize.real.missing_entry: ${entry} (${cause})`);
	}
	source = source.replaceAll("\r\n", "\n");
	const sourceDigest = sha256Text(source);
	const snapshot: SnapshotInputs = {
		clockSeconds: Math.min(Number(epochSeconds), MAX_CLOCK_SECONDS),
		randomSeed: BigInt(`0x${sourceDigest.slice(-16)}`),
	};

	const workspace = await realpath(
		await mkdtemp(join(tmpdir(), "hobo-real-componentize-")),
	);
	let bytes: Uint8Array;
	let engine: string | undefined;
	try {
		const componentSource = /\.(?:[cm]?ts)$/u.test(entry)
			? stripTypeScriptTypes(source, { mode: "transform" })
			: source;

		const witPath = join(workspace, "wit");
		await mkdir(witPath, { recursive: true });
		await writeFile(join(witPath, "world.wit"), wit.source, "utf8");

		const defaultHealth =
			!options.componentizeImpl && !options.importModule && !options.wit;
		const quickJs =
			defaultHealth && LITERAL_HEALTH.test(componentSource)
				? await loadQuickJs()
				: undefined;
		if (quickJs) {
			bytes = await quickJs.compile({
				witPath,
				worldName: wit.worldName,
				source: componentSource,
				snapshot,
			});
			engine = QUICKJS_ENGINE;
		} else {
			const jsEntryPath = join(workspace, "src/service.js");
			await mkdir(dirname(jsEntryPath), { recursive: true });
			await writeFile(jsEntryPath, componentSource, "utf8");
			const env = { SOURCE_DATE_EPOCH: epochSeconds };
			bytes = defaultHealth
				? await compileStarlingMonkey({
						workspace,
						sourcePath: jsEntryPath,
						witSource: wit.source,
						worldName: wit.worldName,
						disableFeatures: [...DISABLED_FEATURES, "fetch-event"],
						env,
						snapshot,
					})
				: parseComponentBytes(
						await impl(jsEntryPath, {
							witPath,
							witSource: wit.source,
							worldName: wit.worldName,
							disableFeatures: DISABLED_FEATURES,
							env,
						}),
					);
		}
		if (defaultHealth) validateRealWasmComponent(bytes);
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}

	const metadata = JSON.stringify({
		schema: REAL_CONTRACT_SCHEMA,
		name: wit.worldName,
		witWorld: wit.witWorld,
		sourceDateEpoch: input.sourceDateEpoch,
		entry,
		sourceDigest,
		toolchain: PINNED_TOOLCHAIN,
		engine,
	});

	const component: WasmComponentArtifact = {
		path: `dist/${wit.worldName}.component.wasm`,
		mediaType: COMPONENT_MEDIA_TYPE,
		digest: sha256Bytes(bytes),
		bytes,
		witWorld: wit.witWorld,
		metadata,
	};

	return {
		component,
		oci: buildOciDescriptor(component),
	};
}

function parseComponentBytes(output: { component: Uint8Array }): Uint8Array {
	if (
		!(output.component instanceof Uint8Array) ||
		output.component.length === 0
	) {
		throw new Error(
			"componentize.real.invalid_component_output: expected non-empty Uint8Array component bytes",
		);
	}
	return output.component;
}

function sha256Text(text: string): string {
	return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function sha256Bytes(bytes: Uint8Array): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
