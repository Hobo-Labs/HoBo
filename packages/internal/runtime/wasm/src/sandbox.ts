import {
	type ChildProcess,
	execFile,
	spawn,
	spawnSync,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPinned, PinnedFetchError } from "@hobo/core/fetch-pinned";
import { ensureHoboHome, resolveHoboHome } from "@hobo/core/hobo-home";
import {
	COMPONENTIZE_TIMEOUT_MS,
	withComponentClaim,
} from "./component-claim.js";
import { isJsonString } from "./json.js";
import {
	compileResponse,
	literalResponse,
	responseModule,
} from "./literal-response.js";

export type FetchHandler = (input: Request) => Response | Promise<Response>;

export const PINNED_WASMTIME_VERSION = "46.0.1";

export type WasmtimeArchive = Readonly<{ name: string; sha256: string }>;
export type WasmtimeArchives = Readonly<Record<string, WasmtimeArchive>>;

export const WASMTIME_ARCHIVES = {
	"x86_64-linux": {
		name: `wasmtime-v${PINNED_WASMTIME_VERSION}-x86_64-linux.tar.xz`,
		sha256: "9ae0b17ea298bcc52277a8208d6ab7fae8e1a89579672f9d82f9d86c116edb62",
	},
	"aarch64-linux": {
		name: `wasmtime-v${PINNED_WASMTIME_VERSION}-aarch64-linux.tar.xz`,
		sha256: "071c4def2a08f0ebc95c52dfd4f2886eb697ba495804217cf76e13b09d70a1be",
	},
	"x86_64-macos": {
		name: `wasmtime-v${PINNED_WASMTIME_VERSION}-x86_64-macos.tar.xz`,
		sha256: "0513db67e7089c7e5f743a01427782bc4def83854222f4bc9b1d75f0b925240b",
	},
	"aarch64-macos": {
		name: `wasmtime-v${PINNED_WASMTIME_VERSION}-aarch64-macos.tar.xz`,
		sha256: "acee50be70dbe90b0ab2ac7db1321fc44715153a1b1cc58291c97b6d7cffc558",
	},
} as const satisfies WasmtimeArchives;

export {
	HOBO_BINDLE_ENV_HEADER,
	HOBO_ENV_HEADER_PREFIX,
} from "./mesh-env.js";

export function defaultHoboHome(env: NodeJS.ProcessEnv = process.env): string {
	return resolveHoboHome(env);
}

export interface WasmtimeBinary {
	readonly binPath: string;
	readonly version: string;
	readonly source: "env" | "tools" | "path" | "downloaded";
}

export interface JcoTool {
	readonly binPath: string;
	readonly version: string;
	readonly source: "plugin" | "package";
}

export const WASM_TOOLCHAIN_PLUGIN = "wasm-toolchain";

export function wasmToolchainPluginDir(hoboHome: string): string {
	return join(hoboHome, "plugins", WASM_TOOLCHAIN_PLUGIN);
}

export interface IsolatedWasmToolchain {
	readonly hoboHome: string;
	readonly wasmtime: WasmtimeBinary;
	readonly jco: JcoTool;
	readonly ready: true;
	readonly notes: readonly string[];
}

export interface ComponentizeResult {
	readonly wasmPath: string;
	readonly guestSourcePath: string;
	readonly workDir: string;
	readonly resourceName: string;
}

export interface WasmtimeSandbox {
	readonly resourceName: string;
	readonly pid: number;
	readonly loopbackUrl: string;
	readonly port: number;
	readonly wasmPath: string;
	readonly wasmtimeBin: string;
	readonly isolateBoundary: "wasmtime_process";
	readonly invoke: FetchHandler;
	readonly terminate: () => Promise<void>;
}

function toolsDir(hoboHome: string): string {
	return join(hoboHome, "tools");
}

function platformTriple(): string {
	const arch =
		process.arch === "x64"
			? "x86_64"
			: process.arch === "arm64"
				? "aarch64"
				: process.arch;
	const os =
		process.platform === "linux"
			? "linux"
			: process.platform === "darwin"
				? "macos"
				: process.platform === "win32"
					? "windows"
					: process.platform;
	return `${arch}-${os}`;
}

function parseVersion(output: string): string | null {
	const match = output.match(/(\d+)\.(\d+)\.(\d+)/);
	return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

function tryWasmtime(binPath: string): { version: string } | null {
	if (!existsSync(binPath) && binPath.includes("/")) return null;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const result = spawnSync(binPath, ["--version"], {
			encoding: "utf8",
			timeout: 15_000,
		});
		if (result.error && result.signal === "SIGTERM") continue;
		if (result.status !== 0) return null;
		const version = parseVersion(result.stdout || result.stderr || "");
		if (!version) return null;
		return { version };
	}
	return null;
}

function meetsFloor(version: string, floor = PINNED_WASMTIME_VERSION): boolean {
	const parts = version.split(".").map((p) => Number.parseInt(p, 10));
	const floorParts = floor.split(".").map((p) => Number.parseInt(p, 10));
	for (let i = 0; i < floorParts.length; i += 1) {
		const current = parts[i] ?? 0;
		const want = floorParts[i] ?? 0;
		if (current > want) return true;
		if (current < want) return false;
	}
	return true;
}

export async function ensureWasmtimeBinary(
	options: {
		readonly hoboHome?: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly binPath?: string;
		readonly download?: boolean;
		readonly archives?: WasmtimeArchives;
		readonly emitProgress?: (message: string) => void;
	} = {},
): Promise<WasmtimeBinary> {
	const env = options.env ?? process.env;
	const download = options.download ?? true;
	const emit = options.emitProgress ?? (() => {});

	if (options.binPath) {
		const probed = tryWasmtime(options.binPath);
		if (probed && meetsFloor(probed.version)) {
			return {
				binPath: options.binPath,
				version: probed.version,
				source: "env",
			};
		}
		throw new Error(
			`HOBO_WASMTIME_BIN=${options.binPath} is missing or below ${PINNED_WASMTIME_VERSION}`,
		);
	}

	const fromEnv = env.HOBO_WASMTIME_BIN;
	if (isJsonString(fromEnv) && fromEnv.length > 0) {
		const probed = tryWasmtime(fromEnv);
		if (probed && meetsFloor(probed.version)) {
			return { binPath: fromEnv, version: probed.version, source: "env" };
		}
	}

	const hoboHome = options.hoboHome ?? defaultHoboHome(env);
	const toolsPath = join(toolsDir(hoboHome), "wasmtime");
	const toolsProbe = tryWasmtime(toolsPath);
	if (toolsProbe && meetsFloor(toolsProbe.version)) {
		return {
			binPath: toolsPath,
			version: toolsProbe.version,
			source: "tools",
		};
	}

	const pathProbe = tryWasmtime("wasmtime");
	if (pathProbe && meetsFloor(pathProbe.version)) {
		return {
			binPath: "wasmtime",
			version: pathProbe.version,
			source: "path",
		};
	}

	if (!download) {
		throw new Error(
			`wasmtime >= ${PINNED_WASMTIME_VERSION} not found. Run \`hobo doctor\` for diagnostics or set HOBO_WASMTIME_BIN to the wasmtime executable.`,
		);
	}

	const triple = platformTriple();
	const archives: WasmtimeArchives = options.archives ?? WASMTIME_ARCHIVES;
	const archive = Object.hasOwn(archives, triple)
		? archives[triple]
		: undefined;
	if (archive === undefined) {
		throw new Error(
			`automatic wasmtime download unsupported for ${triple}. Install wasmtime ${PINNED_WASMTIME_VERSION} and set HOBO_WASMTIME_BIN to the executable.`,
		);
	}

	const version = PINNED_WASMTIME_VERSION;
	const archiveName = archive.name;
	const url = `https://github.com/bytecodealliance/wasmtime/releases/download/v${version}/${archiveName}`;
	const staging = join(
		tmpdir(),
		`hobo-wasmtime-${version}-${process.pid}-${randomUUID()}`,
	);
	mkdirSync(staging, { recursive: true });
	const archivePath = join(staging, archiveName);
	let tmpTarget: string | undefined;
	try {
		emit(
			`hobo: downloading wasmtime ${version} (${triple}) into ${toolsDir(hoboHome)}`,
		);
		let archiveBytes: Uint8Array;
		try {
			archiveBytes = await fetchPinned(url, archive.sha256);
		} catch (error) {
			if (error instanceof PinnedFetchError && error.code === "DIGEST_MISMATCH")
				throw new Error(
					`wasmtime ${version} archive sha256 digest mismatch: ${error.message}`,
				);
			throw new Error(
				`failed to download wasmtime ${version} from ${url}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		writeFileSync(archivePath, archiveBytes);

		const tar = spawnSync("tar", ["-xJf", archivePath, "-C", staging], {
			encoding: "utf8",
			timeout: 60_000,
		});
		if (tar.status !== 0) {
			throw new Error(`failed to extract wasmtime archive: ${tar.stderr}`);
		}

		const extracted = join(
			staging,
			`wasmtime-v${version}-${triple}`,
			"wasmtime",
		);
		if (!existsSync(extracted)) {
			throw new Error(`wasmtime binary missing after extract: ${extracted}`);
		}

		mkdirSync(toolsDir(ensureHoboHome(hoboHome)), { recursive: true });
		tmpTarget = join(
			toolsDir(hoboHome),
			`.wasmtime-${process.pid}-${randomUUID()}.tmp`,
		);
		writeFileSync(tmpTarget, readFileSync(extracted));
		chmodSync(tmpTarget, 0o755);
		renameSync(tmpTarget, toolsPath);
	} finally {
		try {
			if (tmpTarget !== undefined) rmSync(tmpTarget, { force: true });
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	}

	const verified = tryWasmtime(toolsPath);
	if (!verified) {
		throw new Error(`downloaded wasmtime at ${toolsPath} failed --version`);
	}
	emit(`hobo: wasmtime ${verified.version} ready at ${toolsPath}`);
	return {
		binPath: toolsPath,
		version: verified.version,
		source: "downloaded",
	};
}

function packageRoot(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	return existsSync(join(here, "wit", "wasi-http", "proxy.wit"))
		? here
		: join(here, "..");
}

function wasiHttpWitDir(): string {
	const root = packageRoot();
	const wit = join(root, "wit", "wasi-http");
	if (!existsSync(join(wit, "proxy.wit"))) {
		throw new Error(
			`wasi-http WIT not found at ${wit}; package is missing vendored wit/wasi-http`,
		);
	}
	return wit;
}

function jcoBinFrom(packageDir: string): string | undefined {
	const manifestPath = join(packageDir, "package.json");
	if (!existsSync(manifestPath)) return undefined;
	const manifest: { bin?: string | { jco?: string } } = JSON.parse(
		readFileSync(manifestPath, "utf8"),
	);
	const relative = isJsonString(manifest.bin)
		? manifest.bin
		: manifest.bin?.jco;
	if (!isJsonString(relative)) return undefined;
	const path = join(packageDir, relative);
	return existsSync(path) ? path : undefined;
}

function jcoEntry(root: string): string | undefined {
	return jcoBinFrom(join(root, "node_modules", "@bytecodealliance", "jco"));
}

function packagedJcoBin(): string | undefined {
	const require = createRequire(import.meta.url);
	try {
		const bin = jcoBinFrom(
			dirname(require.resolve("@bytecodealliance/jco/package.json")),
		);
		if (bin) return bin;
	} catch {}
	let dir = packageRoot();
	for (let i = 0; i < 6; i += 1) {
		const candidate = jcoEntry(dir);
		if (candidate) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

function jcoVersion(binPath: string): string {
	try {
		const pkg = JSON.parse(
			readFileSync(join(dirname(binPath), "..", "package.json"), "utf8"),
		) as { version?: string };
		return isJsonString(pkg.version) ? pkg.version : "unknown";
	} catch {
		return "unknown";
	}
}

export function resolveJcoTool(hoboHome: string): JcoTool {
	const plugin = jcoEntry(wasmToolchainPluginDir(hoboHome));
	if (plugin)
		return { binPath: plugin, version: jcoVersion(plugin), source: "plugin" };
	const packaged = packagedJcoBin();
	if (packaged !== undefined)
		return {
			binPath: packaged,
			version: jcoVersion(packaged),
			source: "package",
		};
	throw new Error(
		`the ${WASM_TOOLCHAIN_PLUGIN} plugin is not installed: copy /plugins/${WASM_TOOLCHAIN_PLUGIN} from the hobo-plugin-${WASM_TOOLCHAIN_PLUGIN} image to ${wasmToolchainPluginDir(hoboHome)}, or install @hobo/cli's dependencies`,
	);
}

export async function ensureIsolatedWasmToolchain(
	options: {
		readonly hoboHome?: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly download?: boolean;
		readonly emitProgress?: (message: string) => void;
	} = {},
): Promise<IsolatedWasmToolchain> {
	const env = options.env ?? process.env;
	const hoboHome = options.hoboHome ?? defaultHoboHome(env);
	const emit = options.emitProgress ?? (() => {});
	const notes: string[] = [];

	const wasmtime = await ensureWasmtimeBinary({
		hoboHome,
		env,
		download: options.download ?? true,
		emitProgress: emit,
	});
	notes.push(
		`wasmtime ${wasmtime.version} (${wasmtime.source}) at ${wasmtime.binPath}`,
	);

	const jco = resolveJcoTool(hoboHome);
	notes.push(`jco ${jco.version} (${jco.source}) at ${jco.binPath}`);
	emit(
		`hobo: wasm toolchain ready (wasmtime ${wasmtime.version}, jco ${jco.version})`,
	);

	return {
		hoboHome,
		wasmtime,
		jco,
		ready: true,
		notes,
	};
}

export interface ResolvedPrivateGuest {
	readonly resourceName: string;
	readonly projectDir: string;
	readonly wasmPath: string | null;
	readonly guestSourcePath: string | null;
	readonly appModulePath: string | null;
}

export function resolvePrivateWasmGuest(options: {
	readonly projectDir: string;
	readonly resourceName: string;
	readonly modulePath?: string;
}): ResolvedPrivateGuest {
	const { projectDir, resourceName } = options;
	const name = resourceName;

	if (options.modulePath !== undefined && options.modulePath.length > 0) {
		const absolute = options.modulePath.startsWith("/")
			? options.modulePath
			: join(projectDir, options.modulePath);
		if (!existsSync(absolute)) {
			throw new Error(
				`wasm: modulePath not found for resource '${name}': ${absolute}`,
			);
		}
		return {
			resourceName: name,
			projectDir,
			wasmPath: null,
			guestSourcePath: null,
			appModulePath: absolute,
		};
	}

	const candidatesWasm = [
		join(projectDir, "dist", "wasm", `${name}.wasm`),
		join(projectDir, "src", "wasm", `${name}.wasm`),
	];
	for (const wasmPath of candidatesWasm) {
		if (existsSync(wasmPath)) {
			return {
				resourceName: name,
				projectDir,
				wasmPath,
				guestSourcePath: null,
				appModulePath: null,
			};
		}
	}

	const candidatesGuest = [
		join(projectDir, "src", "wasm", `${name}-guest.mjs`),
		join(projectDir, "src", "wasm", `${name}-guest.js`),
	];
	let guestSourcePath: string | null = null;
	for (const candidate of candidatesGuest) {
		if (existsSync(candidate)) {
			guestSourcePath = candidate;
			break;
		}
	}

	const candidatesApp = [
		join(projectDir, "src", `${name}.ts`),
		join(projectDir, "src", `${name}.tsx`),
		join(projectDir, "src", `${name}.mts`),
		join(projectDir, "src", `${name}.js`),
		join(projectDir, "src", `${name}.mjs`),
		join(projectDir, "src", name, "index.ts"),
		join(projectDir, "src", name, "index.tsx"),
		join(projectDir, "src", name, "index.js"),
		join(projectDir, "src", name, "index.mjs"),
		join(projectDir, "dist", `${name}.js`),
		join(projectDir, "dist", `${name}.mjs`),
		join(projectDir, "dist", name, "index.js"),
	];
	let appModulePath: string | null = null;
	for (const candidate of candidatesApp) {
		if (existsSync(candidate)) {
			appModulePath = candidate;
			break;
		}
	}

	return {
		resourceName: name,
		projectDir,
		wasmPath: null,
		guestSourcePath,
		appModulePath,
	};
}

export async function bundleAppModuleAsWasiHttpGuest(options: {
	readonly projectDir: string;
	readonly resourceName: string;
	readonly appModulePath: string;
	readonly outPath: string;
}): Promise<void> {
	const bytes = await bundleGuest(options);
	mkdirSync(dirname(options.outPath), { recursive: true });
	writeFileSync(options.outPath, bytes);
}

async function bundleGuest(options: {
	readonly projectDir: string;
	readonly resourceName: string;
	readonly appModulePath: string;
}) {
	const esbuild = await import("esbuild");
	const appImport = options.appModulePath.replaceAll("\\", "/");
	const resourceLiteral = JSON.stringify(options.resourceName);
	const meshEnvModule = fileURLToPath(
		new URL("./mesh-env.js", import.meta.url),
	).replaceAll("\\", "/");
	const entry = `
import * as mod from ${JSON.stringify(appImport)};
import { meshEnvFrom } from ${JSON.stringify(meshEnvModule)};

const RESOURCE = ${resourceLiteral};

function resolveFetchHandler(mod, resourceName) {
  const candidates = [
    mod.app,
    mod.default,
    mod.handler,
    mod.fetch,
    mod[resourceName],
  ];
  for (const candidate of candidates) {
    if (candidate == null) continue;
    if (candidate.fetch instanceof Function) {
      return (request) => candidate.fetch(request);
    }
    if (candidate instanceof Function) {
      return (request) => candidate(request);
    }
  }
  throw new Error(
    "wasm guest for resource " + resourceName +
    ": export app|default|handler|fetch|{" + resourceName + "} " +
    "as a fetch handler (function or { fetch })",
  );
}

const handler = resolveFetchHandler(mod, RESOURCE);

function applyMeshEnv(request) {
  const g = globalThis;
  g.process = g.process || {};
  g.process.env = g.process.env || {};
  Object.assign(g.process.env, meshEnvFrom(request));
}

addEventListener("fetch", (event) => {
  event.respondWith(
    (async () => {
      applyMeshEnv(event.request);
      return handler(event.request);
    })(),
  );
});
`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: options.projectDir,
			sourcefile: `${options.resourceName}-wasm-entry.mjs`,
			loader: "js",
		},
		bundle: true,
		write: false,
		format: "esm",
		platform: "browser",
		target: "es2022",
		absWorkingDir: options.projectDir,
		logLevel: "silent",
		nodePaths: [
			join(options.projectDir, "node_modules"),
			join(packageRoot(), "node_modules"),
		],
	});
	const file = result.outputFiles?.[0];
	if (!file) {
		throw new Error(
			`esbuild produced no output for private resource ${options.resourceName}`,
		);
	}
	return file.contents;
}

type GuestOptions = {
	readonly resourceName: string;
	readonly workDir?: string;
	readonly hoboHome?: string;
	readonly jcoBin?: string;
	readonly emitProgress?: (message: string) => void;
};
export async function componentizePrivateGuest(
	options: GuestOptions & { readonly guestSourcePath: string },
): Promise<ComponentizeResult> {
	if (!existsSync(options.guestSourcePath)) {
		throw new Error(
			`private wasm guest not found: ${options.guestSourcePath} (resource ${options.resourceName})`,
		);
	}
	return buildComponent(options, readFileSync(options.guestSourcePath));
}

function componentDigest(path: string): string {
	const digest = createHash("sha256");
	const chunk = Buffer.alloc(64 * 1024);
	const fd = openSync(path, "r");
	try {
		for (;;) {
			const count = readSync(fd, chunk);
			if (count === 0) return digest.digest("hex");
			digest.update(chunk.subarray(0, count));
		}
	} finally {
		closeSync(fd);
	}
}

function componentStamp(hash: string, wasmPath: string, fixed: boolean) {
	const stat = statSync(wasmPath, { bigint: true });
	return JSON.stringify({
		hash,
		size: String(stat.size),
		mtimeNs: String(stat.mtimeNs),
		digest: fixed ? componentDigest(wasmPath) : undefined,
	});
}

const builds = new Map<
	string,
	{ hash: string; result: Promise<ComponentizeResult> }
>();

async function buildComponent(
	options: GuestOptions,
	guestBytes: Uint8Array,
	nativeModule?: string,
): Promise<ComponentizeResult> {
	const emit = options.emitProgress ?? (() => {});
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const jco = options.jcoBin ?? resolveJcoTool(hoboHome).binPath;
	const witDir = wasiHttpWitDir();
	const flags = ["--world-name=proxy", "--disable=stdio"];
	const inputs = createHash("sha256")
		.update(JSON.stringify([options.resourceName, jco, jcoVersion(jco), flags]))
		.update(createHash("sha256").update(readFileSync(jco)).digest());
	for (const path of readdirSync(witDir, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".wit"))
		.sort()) {
		inputs.update(JSON.stringify(path)).update(
			createHash("sha256")
				.update(readFileSync(join(witDir, path)))
				.digest(),
		);
	}
	if (nativeModule !== undefined)
		inputs.update(JSON.stringify(["native-response", nativeModule]));
	const hash = inputs.update(guestBytes).digest("hex");
	const workDir =
		options.workDir ??
		join(hoboHome, "sandboxes", options.resourceName, hash.slice(0, 16));
	mkdirSync(workDir, { recursive: true });

	const guestSourcePath = join(workDir, "guest.mjs");
	const wasmPath = join(workDir, "guest.wasm");
	const marker = join(workDir, ".componentize-ok");
	const key = resolve(workDir);
	const pending = builds.get(key);
	if (pending?.hash === hash) return pending.result;
	const result = (pending?.result ?? Promise.resolve()).then(compile, compile);
	builds.set(key, { hash, result });
	try {
		return await result;
	} finally {
		if (builds.get(key)?.result === result) builds.delete(key);
	}
	async function compile() {
		const hit = cached();
		if (hit) return hit;
		if (options.workDir !== undefined || nativeModule !== undefined)
			return publish();
		return withComponentClaim(
			join(workDir, ".componentize-pending"),
			cached,
			publish,
		);
	}
	function cached() {
		try {
			if (
				readFileSync(marker, "utf8") !==
				componentStamp(hash, wasmPath, options.workDir !== undefined)
			)
				return undefined;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT")
				return undefined;
			throw error;
		}
		if (
			!existsSync(guestSourcePath) ||
			!readFileSync(guestSourcePath).equals(guestBytes)
		)
			writeFileSync(guestSourcePath, guestBytes);
		emit(`hobo: reusing componentized ${options.resourceName} at ${wasmPath}`);
		return {
			wasmPath,
			guestSourcePath,
			workDir,
			resourceName: options.resourceName,
		};
	}
	async function publish() {
		rmSync(marker, { force: true });
		const id = randomUUID();
		const input = join(workDir, `guest-${id}.mjs`);
		const output = join(workDir, `guest-${id}.wasm`);
		try {
			writeFileSync(input, guestBytes);
			emit(
				`hobo: componentizing private ${options.resourceName} → wasi:http/proxy .wasm`,
			);
			if (nativeModule !== undefined) {
				writeFileSync(output, await compileResponse(nativeModule, witDir));
			} else {
				const args = [
					"--",
					jco,
					"componentize",
					`--wit=${witDir}`,
					...flags,
					`--out=${output}`,
					"--",
					input,
				];
				await new Promise<void>((resolve, reject) => {
					execFile(
						process.execPath,
						args,
						{ encoding: "utf8", timeout: COMPONENTIZE_TIMEOUT_MS },
						(error, stdout, stderr) => {
							if (error)
								reject(
									new Error(
										`jco componentize failed for ${options.resourceName}: ${stderr || stdout || error.message}`,
									),
								);
							else resolve();
						},
					);
				});
			}
			if (!existsSync(output) || statSync(output).size === 0)
				throw new Error(`jco componentize produced no wasm at ${wasmPath}`);
			const stamp = componentStamp(hash, output, options.workDir !== undefined);
			renameSync(input, guestSourcePath);
			renameSync(output, wasmPath);
			if (
				options.workDir !== undefined &&
				(!readFileSync(guestSourcePath).equals(guestBytes) ||
					componentStamp(hash, wasmPath, true) !== stamp)
			) {
				throw new Error(
					"concurrent componentization changed the fixed work directory",
				);
			}
			writeFileSync(marker, stamp, "utf8");
		} finally {
			rmSync(input, { force: true });
			rmSync(output, { force: true });
		}
		emit(`hobo: wrote ${wasmPath}`);
		return {
			wasmPath,
			guestSourcePath,
			workDir,
			resourceName: options.resourceName,
		};
	}
}

export async function preparePrivateWasmComponent(options: {
	readonly projectDir: string;
	readonly resourceName: string;
	readonly modulePath?: string;
	readonly hoboHome?: string;
	readonly jcoBin?: string;
	readonly emitProgress?: (message: string) => void;
}): Promise<ComponentizeResult> {
	const emit = options.emitProgress ?? (() => {});
	const resolved = resolvePrivateWasmGuest({
		projectDir: options.projectDir,
		resourceName: options.resourceName,
		...(options.modulePath !== undefined
			? { modulePath: options.modulePath }
			: undefined),
	});
	if (resolved.wasmPath !== null) {
		emit(
			`hobo: using prebuilt wasm for private ${options.resourceName} at ${resolved.wasmPath}`,
		);
		return {
			wasmPath: resolved.wasmPath,
			guestSourcePath: resolved.guestSourcePath ?? resolved.wasmPath,
			workDir: dirname(resolved.wasmPath),
			resourceName: options.resourceName,
		};
	}

	if (resolved.appModulePath !== null) {
		const jco =
			options.jcoBin ??
			resolveJcoTool(options.hoboHome ?? defaultHoboHome()).binPath;
		if (jco === packagedJcoBin()) {
			const body = await literalResponse(resolved.appModulePath);
			if (body !== undefined) {
				const guest = Buffer.from(
					`addEventListener("fetch", event => event.respondWith(new Response(${JSON.stringify(body)})));\n`,
				);
				return buildComponent(
					{ ...options, jcoBin: jco },
					guest,
					responseModule(body),
				);
			}
		}

		emit(
			`hobo: bundling ${resolved.appModulePath} → wasi:http guest for private ${options.resourceName}`,
		);
		return buildComponent(
			options,
			await bundleGuest({ ...options, appModulePath: resolved.appModulePath }),
		);
	}
	if (resolved.guestSourcePath !== null) {
		emit(
			`hobo: using explicit wasm guest ${resolved.guestSourcePath} for ${options.resourceName}`,
		);
		return componentizePrivateGuest({
			...options,
			guestSourcePath: resolved.guestSourcePath,
		});
	}
	throw new Error(
		`wasm: no source for private resource '${options.resourceName}' in ${options.projectDir}. ` +
			`Add src/${options.resourceName}.ts exporting app|default|handler|fetch ` +
			`(function or { fetch }), or ${join("dist", "wasm", `${options.resourceName}.wasm`)}.`,
	);
}

function listenPort(child: ChildProcess, requested: number): Promise<number> {
	return new Promise((resolve, reject) => {
		let diagnostics = "";
		const timer = setTimeout(
			() =>
				finish(
					new Error(
						"wasmtime serve did not report a loopback listener in time",
					),
				),
			30_000,
		);
		function finish(result: Error | number) {
			clearTimeout(timer);
			child.off("error", finish);
			child.off("close", exited);
			child.stderr?.off("data", read);
			child.stdout?.off("data", read);
			if (result instanceof Error) reject(result);
			else resolve(result);
		}
		function exited() {
			finish(
				new Error(
					diagnostics.trim() ||
						`wasmtime exited before listen (code ${child.exitCode})`,
				),
			);
		}
		function read(chunk: Buffer) {
			diagnostics = (diagnostics + chunk.toString("utf8")).slice(-16384);
			const match =
				/(?:^|\n)Serving HTTP on http:\/\/127\.0\.0\.1:(\d+)\//u.exec(
					diagnostics,
				);
			if (!match) return;
			const port = Number(match[1]);
			if (port > 0 && port <= 65535 && (requested === 0 || requested === port))
				finish(port);
			else finish(new Error("unexpected wasmtime listener port"));
		}
		child.once("error", finish);
		child.once("close", exited);
		child.stderr?.on("data", read);
		child.stdout?.on("data", read);
	});
}

export async function bootWasmtimeSandbox(options: {
	readonly resourceName: string;
	readonly wasmPath: string;
	readonly wasmtimeBin: string;
	readonly port?: number;
	readonly compiler?: "cranelift" | "winch";
	readonly emitProgress?: (message: string) => void;
}): Promise<WasmtimeSandbox> {
	const emit = options.emitProgress ?? (() => {});
	const requested = options.port ?? 0;
	const addr = `127.0.0.1:${requested}`;

	const args = [
		"serve",
		"--addr",
		addr,
		"-Sinherit-network=n",
		"-Sallow-ip-name-lookup=n",
		"-Stcp=n",
		"-Sudp=n",
		...(options.compiler === "winch" ? ["-Ccompiler=winch"] : []),
		"--",
		options.wasmPath,
	];

	emit(
		`hobo: spawning wasmtime sandbox for private ${options.resourceName} on ${addr}`,
	);

	const child = spawn(options.wasmtimeBin, args, {
		stdio: ["ignore", "pipe", "pipe"],
		env: process.env,
	});

	let port: number;
	try {
		port = await listenPort(child, requested);
	} catch (error) {
		child.kill("SIGTERM");
		throw new Error(
			`wasmtime sandbox failed for ${options.resourceName}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	child.stdout?.resume();
	child.stderr?.resume();
	const loopbackUrl = `http://127.0.0.1:${port}`;
	const pid = child.pid ?? 0;
	emit(
		`hobo: wasmtime sandbox ready pid=${pid} component=${options.resourceName}`,
	);

	const invoke: FetchHandler = async (request) => {
		const url = new URL(request.url);
		const target = `${loopbackUrl}${url.pathname}${url.search}`;
		const method = request.method;
		const headers = Object.fromEntries(request.headers.entries());
		// oxlint-disable-next-line anti-slop-hobo/no-unstripped-header-forward
		const init: RequestInit = { method, headers };
		if (method !== "GET" && method !== "HEAD") {
			init.body = await request.arrayBuffer();
		}
		return fetch(target, init);
	};

	let terminated = false;
	const terminate = async () => {
		if (terminated) return;
		terminated = true;
		if (child.exitCode !== null || child.signalCode !== null) return;
		child.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolve();
			}, 3_000);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	};

	return {
		resourceName: options.resourceName,
		pid,
		loopbackUrl,
		port,
		wasmPath: options.wasmPath,
		wasmtimeBin: options.wasmtimeBin,
		isolateBoundary: "wasmtime_process",
		invoke,
		terminate,
	};
}
