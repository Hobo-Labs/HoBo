import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BindleDefinition } from "@hobo/bindles";
import { bindleScope, descriptorFromHandle } from "@hobo/bindles/topology";
import { camp } from "@hobo/camps";
import type { YardRuntime } from "@hobo/cli";
import { type Yard, yard } from "@hobo/yards";
import { createDefaultYardRuntime } from "./compose.js";
import { defaultHoboHome } from "./hobo-home.js";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "./json.js";
import {
	BARE_METAL_PROVIDER_ID,
	createBareMetalProvider,
} from "./local-provider.js";

// Local Yard: provider-specific control plane on the operator's machine
// (glossary: Yard). `hobo yard init` installs it; `hobo dev` opens the Yard,
// places the project Bindle into a Camp, and runs the Camp's component host
// with Aspire-compatible service discovery (services__*).

// public-contract: yard document schema id persisted under HOBO_HOME.
export const BARE_METAL_YARD_SCHEMA = "hobo.yard/v1" as const;
// public-contract: yard kind discriminator for the bare-metal lane.
export const BARE_METAL_YARD_KIND = "bare-metal" as const;
// public-contract: default yard name when none is supplied.
export const DEFAULT_BARE_METAL_YARD_NAME = "local";
export const DEFAULT_DEV_PORT = 4000;

/**
 * Camp **component host** backend for a local Yard (glossary: Component host
 * is a Camp capability, not the Yard itself).
 * - local: process-local mesh + in-process private components (`@hobo/runtime-local`)
 * - wasm: Wasmtime OS-process sandboxes (`@hobo/runtime-wasm`)
 * - oci: WASM-on-OCI scheduled on Kubernetes (`@hobo/runtime-oci`)
 * - cloud-native: multi-cloud host registry (`@hobo/runtime-cloud-native`)
 */
export const COMPONENT_HOST_KINDS = [
	"local",
	"wasm",
	"oci",
	"cloud-native",
] as const;
export type ComponentHostKind = (typeof COMPONENT_HOST_KINDS)[number];
// public-contract: default component-host kind when `--host` is not given.
export const DEFAULT_COMPONENT_HOST: ComponentHostKind = "local";
export function normalizeComponentHostKind(
	raw: JsonValue | undefined,
): ComponentHostKind {
	const host = COMPONENT_HOST_KINDS.find((kind) => kind === raw);
	if (host === undefined)
		throw new TypeError(
			`yard config componentHost must be one of ${COMPONENT_HOST_KINDS.join("|")} (got ${String(raw)})`,
		);
	return host;
}

export function assertComponentHostField(
	options: JsonObject | { readonly componentHost?: ComponentHostKind },
): void {
	if ("host" in options)
		throw new TypeError(
			"unexpected host field; select the Camp runtime with componentHost",
		);
}

export interface BareMetalYardConfig {
	readonly schemaVersion: typeof BARE_METAL_YARD_SCHEMA;
	readonly kind: typeof BARE_METAL_YARD_KIND;
	readonly name: string;
	readonly dataDir: string;
	readonly providerId: typeof BARE_METAL_PROVIDER_ID;
	readonly defaultPort: number;
	readonly componentHost: ComponentHostKind;
}

export interface BareMetalYard {
	readonly config: BareMetalYardConfig;
	readonly runtime: YardRuntime;
	readonly close: () => void;
}

export { defaultHoboHome } from "./hobo-home.js";

export function yardConfigPath(hoboHome: string): string {
	return join(hoboHome, "yard.json");
}

export function defaultYardDataDir(hoboHome: string, name: string): string {
	return join(hoboHome, "yards", name);
}

export function parseBareMetalYardConfig(
	input: JsonValue | undefined,
): BareMetalYardConfig {
	if (!isJsonObject(input)) {
		throw new TypeError("yard config must be an object");
	}
	const raw = input;
	if (raw.schemaVersion !== BARE_METAL_YARD_SCHEMA) {
		throw new TypeError(
			`yard config schemaVersion must be ${BARE_METAL_YARD_SCHEMA}`,
		);
	}
	if (raw.kind !== BARE_METAL_YARD_KIND) {
		throw new TypeError(`yard config kind must be ${BARE_METAL_YARD_KIND}`);
	}
	if (!isJsonString(raw.name) || raw.name.length === 0) {
		throw new TypeError("yard config name must be a non-empty string");
	}
	if (!isJsonString(raw.dataDir) || raw.dataDir.length === 0) {
		throw new TypeError("yard config dataDir must be a non-empty string");
	}
	if (raw.providerId !== BARE_METAL_PROVIDER_ID) {
		throw new TypeError(
			`yard config providerId must be ${BARE_METAL_PROVIDER_ID}`,
		);
	}
	const defaultPort =
		isJsonNumber(raw.defaultPort) && Number.isInteger(raw.defaultPort)
			? raw.defaultPort
			: DEFAULT_DEV_PORT;
	assertComponentHostField(raw);
	const componentHost = normalizeComponentHostKind(raw.componentHost);
	return {
		schemaVersion: BARE_METAL_YARD_SCHEMA,
		kind: BARE_METAL_YARD_KIND,
		name: raw.name,
		dataDir: raw.dataDir,
		providerId: BARE_METAL_PROVIDER_ID,
		defaultPort,
		componentHost,
	};
}

export function scaffoldBareMetalYardConfig(
	options: {
		readonly hoboHome?: string;
		readonly name?: string;
		readonly dataDir?: string;
		readonly defaultPort?: number;
		readonly componentHost?: ComponentHostKind;
	} = {},
): BareMetalYardConfig {
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const name = options.name ?? DEFAULT_BARE_METAL_YARD_NAME;
	assertComponentHostField(options);
	const componentHost = normalizeComponentHostKind(
		options.componentHost === undefined
			? DEFAULT_COMPONENT_HOST
			: options.componentHost,
	);
	return {
		schemaVersion: BARE_METAL_YARD_SCHEMA,
		kind: BARE_METAL_YARD_KIND,
		name,
		dataDir: options.dataDir ?? defaultYardDataDir(hoboHome, name),
		providerId: BARE_METAL_PROVIDER_ID,
		defaultPort: options.defaultPort ?? DEFAULT_DEV_PORT,
		componentHost,
	};
}

export function initBareMetalYard(
	options: {
		readonly hoboHome?: string;
		readonly name?: string;
		readonly dataDir?: string;
		readonly defaultPort?: number;
		readonly componentHost?: ComponentHostKind;
		readonly force?: boolean;
	} = {},
) {
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const configPath = yardConfigPath(hoboHome);
	if (existsSync(configPath) && options.force !== true) {
		throw new Error(
			`local Yard already configured at ${configPath} — first-run already happened. Run \`hobo yard status\` or pass --force to overwrite`,
		);
	}
	const config = scaffoldBareMetalYardConfig(options);
	mkdirSync(hoboHome, { recursive: true });
	mkdirSync(config.dataDir, { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`, "utf8");
	return { config, configPath };
}

export function loadBareMetalYardConfig(
	hoboHome: string = defaultHoboHome(),
): BareMetalYardConfig | null {
	const configPath = yardConfigPath(hoboHome);
	if (!existsSync(configPath)) {
		return null;
	}
	const text = readFileSync(configPath, "utf8");
	JSON.parse(text);
	return parseBareMetalYardConfig(parseJsonValue(text));
}

/**
 * Open the installed local Yard (or init a default one when missing).
 * Uses the composition root's YardRuntime with a durable dataDir so plan/up
 * facts and Bindle serves share one control-plane scope.
 */
export function openBareMetalYard(
	options: { readonly hoboHome?: string; readonly autoInit?: boolean } = {},
): BareMetalYard {
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	let config = loadBareMetalYardConfig(hoboHome);
	if (config === null) {
		if (options.autoInit === false) {
			throw new Error(
				`no local Yard at ${yardConfigPath(hoboHome)}; run \`hobo yard init\``,
			);
		}
		config = initBareMetalYard({ hoboHome }).config;
	}
	mkdirSync(config.dataDir, { recursive: true });
	const runtime = createDefaultYardRuntime({ dataDir: config.dataDir });
	return {
		config,
		runtime,
		close: () => {
			// SAFETY: assertion required at this I/O or test boundary.
			const store = runtime.store as { close?: () => void };
			store.close?.();
		},
	};
}

/**
 * Compose a real Yard topology for a Bindle deployment:
 * Yard owns provider; Camp is provider-neutral shape (no Bindle ownership).
 * Bindle attaches via deployment request, not Camp fields.
 * (Junction ⊃ Yard ⊃ Camp; Bindle is attached to Yard/Camp at deploy time.)
 */
export function composeBareMetalTopology(
	definition: BindleDefinition,
	options: {
		readonly yardName?: string;
		readonly campEnv?: string;
		readonly dataDir: string;
	},
): Yard {
	// Bindle is collected for side-effect validation only; it is not stored on Camp.
	void bindleScope(definition.name, (collector) => {
		for (const resource of Object.values(definition.resources)) {
			const port =
				resource.kind === "api" ||
				resource.kind === "web" ||
				resource.kind === "service"
					? "wasi:http"
					: resource.kind === "kv"
						? "hobo:key-value"
						: resource.kind === "bucket"
							? "hobo:object-store"
							: "hobo:data";
			collector.use(
				descriptorFromHandle({
					kind: resource.kind,
					name: resource.name,
					port,
				}),
			);
		}
	});

	const homeCamp = camp(options.campEnv ?? "dev", {
		envType: "development",
		require: ["managed-http-runtime"],
		runtimeRequirements: ["local"],
		labels: { bindle: definition.name },
	});

	return yard(options.yardName ?? "bare-metal", {
		provider: BARE_METAL_PROVIDER_ID,
		regions: ["local"],
		componentHosts: ["local", "wasm", "oci"],
		camps: [homeCamp],
		properties: {
			dataDir: options.dataDir,
		},
	});
}

/** Ensure the bare-metal provider is available for topology authoring. */
export function bareMetalProvider() {
	return createBareMetalProvider();
}
