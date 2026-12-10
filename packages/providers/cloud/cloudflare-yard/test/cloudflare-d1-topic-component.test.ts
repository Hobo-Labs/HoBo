import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import * as Bundle from "alchemy/Bundle/Bundle";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	cloudflareD1TopicBusMapper,
	withCloudflareD1TopicBus,
} from "../src/cloudflare-d1-topic-bus.js";

it("runs a verified async topic component against D1 in workerd", async () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const witRoot = resolve(root, "../../../runtime/wit");
	const fromWit = createRequire(join(witRoot, "package.json"));
	const { componentize } = await import(
		pathToFileURL(fromWit.resolve("componentize-qjs")).href
	);
	const { transpile, writeFiles } = await import(
		pathToFileURL(fromWit.resolve("@bytecodealliance/jco-transpile")).href
	);
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-topic-component-"));
	let simulator: Miniflare | undefined;
	try {
		const app = bindle("shop", (b) => ({
			orders: b.topic().allow("publish"),
			dead: b.topic().allow("publish"),
		}));
		const mapping = mapBindleToAlchemy(
			withCloudflareD1TopicBus(app, ["orders", "dead"]),
			{ topic: cloudflareD1TopicBusMapper(["orders", "dead"]) },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const mapped = await Effect.runPromise(
			Effect.provideService(mapping, StackContext, {
				name: "shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}) as Effect.Effect<AlchemyBindleMapping>,
		);
		const databaseId = mapped.primary.dead?.FQN;
		if (!databaseId) throw new Error("mapped D1 database missing");
		const original = await readFile(
			join(
				witRoot,
				"wit/deps/hobo-durable-messaging/hobo-durable-messaging.wit",
			),
			"utf8",
		);
		const witPath = join(directory, "probe.wit");
		await writeFile(
			witPath,
			`${original}\nworld bridge-test { import messaging; export run: async func() -> string; }\n`,
		);
		const interfaceName = "hobo:durable-messaging/messaging@0.1.0";
		const guest = `import { limits, publish } from '${interfaceName}';
export async function run() {
 const l = await limits();
 const a = await publish({operation:{id:'v1.10000.abcdefghijklmn02',expiresAtMs:10000n},topic:'orders',message:{id:'m1',subject:'created',payload:new Uint8Array([4,7]),attributes:[]}});
 const b = await publish({operation:{id:'v1.10000.abcdefghijklmn03',expiresAtMs:10000n},topic:'other',message:{id:'m2',subject:'created',payload:new Uint8Array([9]),attributes:[]}});
 return l.tag + ':' + a.tag + ':' + b.tag;
}`;
		const built = await componentize({
			witPath,
			jsSource: guest,
			world: "bridge-test",
			stubWasi: true,
		});
		const binary = join(directory, "probe.wasm");
		await writeFile(binary, built.component);
		const compiled = await transpile(binary, {
			name: "probe",
			instantiation: "async",
			asyncMode: "jspi",
			asyncImports: ["limits", "publish"].map(
				(name) => `${interfaceName}#${name}`,
			),
			asyncExports: ["run"],
			wasiShim: false,
		});
		const output = join(directory, "compiled");
		await writeFiles(compiled.files, { baseDir: output });
		const bundleDirectory = join(directory, "app");
		await Effect.runPromise(
			Bundle.build(
				{
					input: join(
						root,
						"test/fixtures/cloudflare-d1-topic-component-app.ts",
					),
					platform: "node",
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: bundleDirectory,
					format: "esm",
					entryFileNames: "main.js",
					codeSplitting: false,
				},
			),
		);
		const names = (await readdir(output))
			.filter((name) => name.endsWith(".wasm"))
			.sort();
		if (names.length === 0) throw new Error("component has no core modules");
		const imports = names
			.map((name, index) => `import module${index} from './${name}';`)
			.join("\n");
		const mappings = names
			.map((name, index) => `${JSON.stringify(name)}: module${index}`)
			.join(",");
		const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
		const entry = `import { createProbe } from './application.js';\nimport { instantiate } from './probe.js';\n${imports}\nexport default createProbe(instantiate, {${mappings}}, ${JSON.stringify(digest)});`;
		const wasm = await Promise.all(
			names.map(async (name) => ({
				type: "CompiledWasm" as const,
				path: name,
				contents: await readFile(join(output, name)),
			})),
		);
		simulator = new Miniflare({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			modules: [
				{ type: "ESModule", path: "entry.js", contents: entry },
				{
					type: "ESModule",
					path: "application.js",
					contents: await readFile(join(bundleDirectory, "main.js"), "utf8"),
				},
				{
					type: "ESModule",
					path: "probe.js",
					contents: await readFile(join(output, "probe.js"), "utf8"),
				},
				...wasm,
			],
			d1Databases: { DB: databaseId },
		});
		const response = await simulator.dispatchFetch("http://test/");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("available:committed:unknown");
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
