import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
	buildQuickJsStation,
	type ComponentTools,
	enginePath,
	noticesPath,
} from "../../../../scripts/quickjs-station.mjs";
import { examplesWorkspaceRoot } from "../yard-deploy-source.js";
import {
	type BrowserStationInvokeRequest,
	type BrowserStationInvokeResponse,
	buildBrowserStationGuestSource,
} from "./guest-source.js";

interface Station {
	invoke(input: BrowserStationInvokeRequest): BrowserStationInvokeResponse;
}

interface Compiler extends ComponentTools {
	transpile(
		bytes: Uint8Array,
		options: {
			name: string;
			instantiation: "async";
			perfSyncFastPath: boolean;
		},
	): Promise<{ files: Record<string, Uint8Array<ArrayBuffer>> }>;
}

it("runs the station ABI in isolated QuickJS instances and rejects WIT drift", async () => {
	const workspace = examplesWorkspaceRoot();
	const require = createRequire(
		path.join(workspace, "packages/internal/runtime/wasm/package.json"),
	);
	const jco: Compiler = await import(
		pathToFileURL(require.resolve("@bytecodealliance/jco")).href
	);
	const root = await mkdtemp(path.join(tmpdir(), "station-engine-"));
	try {
		const sourcePath = path.join(root, "guest.js");
		const witWorld = await readFile(
			path.join(workspace, "examples/browser-runtime/wit/station.wit"),
			"utf8",
		);
		const source = buildBrowserStationGuestSource([
			{
				id: "counter",
				runtime: {
					schemaVersion: "hobo.try-runtime/v1",
					resources: { counter: { kind: "kv", initial: { count: 0 } } },
					routes: [
						{
							method: "POST",
							path: "/count",
							action: "increment",
							resource: "counter",
						},
						{ method: "GET", path: "/health", action: "health" },
					],
				},
			},
		]);
		await writeFile(sourcePath, source);
		const bytes = await buildQuickJsStation(jco, { sourcePath, witWorld });
		const { files } = await jco.transpile(bytes, {
			name: "station",
			instantiation: "async",
			perfSyncFastPath: true,
		});
		const engine = await readFile(enginePath);
		const emitted = Object.values(files).find((file) =>
			engine.equals(file.subarray(0, engine.length)),
		);
		if (!emitted) throw new Error("Missing original QuickJS module");
		const licenses = WebAssembly.Module.customSections(
			await WebAssembly.compile(emitted),
			"license",
		);
		expect(licenses).toHaveLength(1);
		expect(Buffer.from(licenses[0] ?? new ArrayBuffer(0))).toEqual(
			await readFile(noticesPath),
		);
		const bindings: {
			instantiate(
				load: (name: string) => Promise<WebAssembly.Module>,
			): Promise<Station>;
		} = await import(
			`data:text/javascript;base64,${Buffer.from(files["station.js"]).toString("base64")}`
		);
		const create = () =>
			bindings.instantiate((name) => WebAssembly.compile(files[name]));
		const first = await create();
		const request = {
			exampleId: "counter",
			stationId: "",
			method: "POST",
			path: "/count",
			bodyJson: '{"by":2}',
		};
		expect(first.invoke({ ...request, bodyJson: "{" }).status).toBe(400);
		expect(first.invoke(request).bodyJson).toBe('{"count":2}');
		const stationId = "🌱\u0000東京".repeat(10000);
		const health = first.invoke({
			...request,
			method: "GET",
			path: "/health",
			stationId,
		});
		expect(JSON.parse(health.bodyJson).station).toBe(stationId);
		expect(first.invoke(request).bodyJson).toBe('{"count":4}');
		expect((await create()).invoke(request).bodyJson).toBe('{"count":2}');
		await expect(
			buildQuickJsStation(jco, {
				sourcePath,
				witWorld: witWorld.replace("status: u32", "status: u64"),
			}),
		).rejects.toThrow("exports differ");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 60_000);
