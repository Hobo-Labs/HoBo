import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	BrowserStationRequestSchema,
	BrowserStationResponseSchema,
} from "../../../_generated/browser_station_pb.js";
import type { JsonValue } from "../../json-inspect.js";
import {
	browserWitRuntimeAvailable,
	buildBrowserWitStationHtml,
	createBrowserWitStationHost,
	parseBrowserRuntimeManifest,
	waitForStation,
} from "./browser-station.js";
import {
	type BrowserStationInvokeRequest,
	type BrowserStationInvokeResponse,
	buildBrowserStationGuestSource,
} from "./guest-source.js";

type GuestModule = {
	invoke(request: BrowserStationInvokeRequest): BrowserStationInvokeResponse;
};

const counterRuntime = {
	schemaVersion: "hobo.try-runtime/v1" as const,
	resources: {
		counter: { kind: "kv" as const, initial: { count: 0 } },
	},
	routes: [
		{
			method: "GET" as const,
			path: "/api/count",
			action: "read" as const,
			resource: "counter",
			key: "count",
		},
		{
			method: "POST" as const,
			path: "/api/count",
			action: "increment" as const,
			resource: "counter",
			key: "count",
		},
	],
};

const todosRuntime = {
	schemaVersion: "hobo.try-runtime/v1" as const,
	resources: {
		todos: { kind: "kv" as const, initial: [] },
	},
	routes: [
		{ method: "GET" as const, path: "/health", action: "health" as const },
		{
			method: "GET" as const,
			path: "/api/todos",
			action: "list" as const,
			resource: "todos",
		},
		{
			method: "POST" as const,
			path: "/api/todos",
			action: "create" as const,
			resource: "todos",
		},
		{
			method: "PATCH" as const,
			path: "/api/todos/:id",
			action: "toggle" as const,
			resource: "todos",
		},
	],
};

function manifest(
	overrides: { readonly [key: string]: JsonValue | undefined } = {},
) {
	return parseBrowserRuntimeManifest({
		schemaVersion: "hobo.browser-wit-runtime/v1",
		entryModule: "station.js",
		componentDigest: `sha256:${"a".repeat(64)}`,
		sourceDigest: `sha256:${"d".repeat(64)}`,
		buildDigest: `sha256:${"e".repeat(64)}`,
		witWorld: "hobo:try/browser-station@0.1.0",
		toolchain: { jco: "1.24.3", componentizeJs: "0.21.0", esbuild: "0.25.0" },
		assets: ["station.js"],
		assetDigests: {
			"station.js": `sha256:${"b".repeat(64)}`,
		},
		...overrides,
	} as JsonValue);
}

describe("browser WIT Environment Station", () => {
	it("derives executable guest behavior from the example runtime descriptor", async () => {
		const source = buildBrowserStationGuestSource([
			{ id: "hello-counter", runtime: counterRuntime },
		]);
		const guest = (await import(
			`data:text/javascript,${encodeURIComponent(source)}`
		)) as GuestModule;

		const response = guest.invoke({
			exampleId: "hello-counter",
			stationId: "station:browser:test",
			method: "POST",
			path: "/api/count",
			bodyJson: JSON.stringify({ by: 2 }),
		});
		expect({
			status: response.status,
			body: JSON.parse(response.bodyJson),
		}).toEqual({
			status: 200,
			body: { count: 2 },
		});
	});

	it("implements greet from hello-world handlers.txt guest handlers", async () => {
		const { loadExamplesCatalog } = await import("../catalog.js");
		const catalog = await loadExamplesCatalog();
		const hello = catalog.find(({ id }) => id === "hello-world");
		if (hello === undefined) throw new Error("missing hello-world example");
		expect(hello.handlersSource).toContain("Hello World!");
		expect(hello.source).toContain("b.web()");
		expect(hello.source).not.toContain("@trainable");
		expect(hello.source).not.toContain("handlers.txt");
		const source = buildBrowserStationGuestSource([
			{
				id: hello.id,
				runtime: hello.runtime,
				handlersSource: hello.handlersSource,
			},
		]);
		const guest = (await import(
			`data:text/javascript,${encodeURIComponent(source)}`
		)) as GuestModule;
		const invoke = (body: JsonValue) => {
			const response = guest.invoke({
				exampleId: "hello-world",
				stationId: "station:browser:test",
				method: "POST",
				path: "/api/greet",
				bodyJson: JSON.stringify(body),
			});
			return { status: response.status, body: JSON.parse(response.bodyJson) };
		};
		expect(invoke({})).toEqual({
			status: 200,
			body: { greeting: "Hello World!" },
		});
		expect(invoke({ name: "Bo" })).toEqual({
			status: 200,
			body: { greeting: "Hello, Bo!" },
		});
	}, 60_000);

	it("implements list/create/toggle via kv-backed built-in guest actions", async () => {
		const source = buildBrowserStationGuestSource([
			{ id: "fixture-todos", runtime: todosRuntime },
		]);
		const guest = (await import(
			`data:text/javascript,${encodeURIComponent(source)}`
		)) as GuestModule;
		const invoke = (method: string, path: string, body?: JsonValue) => {
			const response = guest.invoke({
				exampleId: "fixture-todos",
				stationId: "station:browser:test",
				method,
				path,
				bodyJson: JSON.stringify(body ?? {}),
			});
			return { status: response.status, body: JSON.parse(response.bodyJson) };
		};
		expect(
			invoke("POST", "/api/todos", { text: "ship it", completed: false }),
		).toEqual({
			status: 201,
			body: { id: "1", text: "ship it", completed: false },
		});
		expect(invoke("GET", "/api/todos")).toEqual({
			status: 200,
			body: { items: [{ id: "1", text: "ship it", completed: false }] },
		});
		expect(invoke("PATCH", "/api/todos/:id", { id: "1" })).toEqual({
			status: 200,
			body: { id: "1", text: "ship it", completed: true },
		});
	}, 30_000);

	it("executes the declared notes delete route", async () => {
		const source = buildBrowserStationGuestSource([
			{
				id: "kv-notes",
				runtime: {
					schemaVersion: "hobo.try-runtime/v1",
					resources: { notes: { kind: "kv", initial: [] } },
					routes: [
						{
							method: "POST",
							path: "/api/notes",
							action: "create",
							resource: "notes",
						},
						{
							method: "DELETE",
							path: "/api/notes/:id",
							action: "delete",
							resource: "notes",
						},
						{
							method: "GET",
							path: "/api/notes",
							action: "list",
							resource: "notes",
						},
					],
				},
			},
		]);
		const guest = (await import(
			`data:text/javascript,${encodeURIComponent(source)}`
		)) as GuestModule;
		const invoke = (method: string, path: string, body?: JsonValue) =>
			((response) => ({
				status: response.status,
				body: JSON.parse(response.bodyJson),
			}))(
				guest.invoke({
					exampleId: "kv-notes",
					stationId: "station:browser:test",
					method,
					path,
					bodyJson: JSON.stringify(body ?? {}),
				}),
			);

		const created = invoke("POST", "/api/notes", {
			id: "spoofed",
			text: "ship it",
		});
		expect(created).toEqual({
			status: 201,
			body: { id: "1", text: "ship it" },
		});
		expect(invoke("DELETE", "/api/notes/:id", { id: "1" })).toEqual({
			status: 200,
			body: { id: "1", text: "ship it" },
		});
		expect(invoke("GET", "/api/notes")).toEqual({
			status: 200,
			body: { items: [] },
		});
	});

	it("reconciles generated protobuf, CUE, and WIT request/response views", async () => {
		const request = create(BrowserStationRequestSchema, {
			exampleId: "hello-counter",
			stationId: "station:browser:test",
			method: "POST",
			path: "/api/count",
			bodyJson: JSON.stringify({ by: 1 }),
		});
		const response = create(BrowserStationResponseSchema, {
			status: 200,
			bodyJson: JSON.stringify({ count: 1 }),
		});
		const [wit, proto, cue] = await Promise.all([
			readFile(
				new URL(
					"../../../../../../examples/browser-runtime/wit/station.wit",
					import.meta.url,
				),
				"utf8",
			),
			readFile(
				new URL(
					"../../../../data-models/browser_station.proto",
					import.meta.url,
				),
				"utf8",
			),
			readFile(
				new URL("../../../../data-models/browser_station.cue", import.meta.url),
				"utf8",
			),
		]);

		expect(request).toMatchObject({
			exampleId: "hello-counter",
			bodyJson: '{"by":1}',
		});
		expect(response).toMatchObject({ status: 200, bodyJson: '{"count":1}' });
		expect(wit).toContain(
			"export invoke: func(request: invoke-request) -> invoke-response",
		);
		expect(proto).toContain("message BrowserStationRequest");
		expect(cue).toContain("#BrowserStationRequest");
	});

	it("instantiates the component inside the blob host and reports lifecycle only", () => {
		const runtimeManifest = manifest({
			assets: ["station.js", "station.core.wasm"],
			assetDigests: {
				"station.js": `sha256:${"b".repeat(64)}`,
				"station.core.wasm": `sha256:${"c".repeat(64)}`,
			},
		});
		const html = buildBrowserWitStationHtml({
			exampleId: "hello-counter",
			title: "Hello Counter",
			ui: "counter",
			stationId: "station:browser:test",
			targetLabel: "Browser WASM",
			entryModuleSource:
				"export const $init = Promise.resolve(); export function invoke() {}",
			wasmAssets: [{ name: "station.core.wasm", base64: "AGFzbQAAAAA=" }],
			manifest: runtimeManifest,
			runtime: counterRuntime,
		});

		expect(html).toContain("new Blob([moduleSource]");
		expect(html).toContain("URL.createObjectURL");
		expect(html).toContain("await component.$init");
		expect(html).toContain("component.invoke");
		expect(html).toContain('await call("read", undefined, true)');
		expect(html).toContain('status: "ready"');
		expect(html).not.toContain("parent.invoke");
		expect(html).not.toContain("claim token");
	});

	it("exposes the notes delete route as a user action", () => {
		const html = buildBrowserWitStationHtml({
			exampleId: "kv-notes",
			title: "KV Notes",
			ui: "notes",
			stationId: "station:browser:test",
			targetLabel: "Browser WASM",
			entryModuleSource:
				"export const $init = Promise.resolve(); export function invoke() {}",
			wasmAssets: [],
			manifest: manifest(),
			runtime: {
				schemaVersion: "hobo.try-runtime/v1",
				resources: { notes: { kind: "kv", initial: [] } },
				routes: [
					{
						method: "POST",
						path: "/api/notes",
						action: "create",
						resource: "notes",
					},
					{
						method: "DELETE",
						path: "/api/notes/:id",
						action: "delete",
						resource: "notes",
					},
					{
						method: "GET",
						path: "/api/notes",
						action: "list",
						resource: "notes",
					},
				],
			},
		});

		expect(html).toContain('call("delete", { id: item.id })');
	});

	it("exposes hello and saas host UI mounts", () => {
		const helloHtml = buildBrowserWitStationHtml({
			exampleId: "hello-world",
			title: "Hello World",
			ui: "hello",
			stationId: "station:browser:test",
			targetLabel: "Browser WASM",
			entryModuleSource:
				"export const $init = Promise.resolve(); export function invoke() {}",
			wasmAssets: [],
			manifest: manifest(),
			runtime: {
				schemaVersion: "hobo.try-runtime/v1",
				resources: {},
				routes: [{ method: "POST", path: "/api/greet", action: "greet" }],
			},
		});
		expect(helloHtml).toContain('button("Greet", "greet"');

		const saasHtml = buildBrowserWitStationHtml({
			exampleId: "sample",
			title: "Sample",
			ui: "saas",
			stationId: "station:browser:test",
			targetLabel: "Browser WASM",
			entryModuleSource:
				"export const $init = Promise.resolve(); export function invoke() {}",
			wasmAssets: [],
			manifest: manifest(),
			runtime: {
				schemaVersion: "hobo.try-runtime/v1",
				resources: {
					users: { kind: "kv", initial: [] },
					session: { kind: "kv", initial: null },
					products: { kind: "kv", initial: [] },
					orders: { kind: "kv", initial: [] },
				},
				routes: [
					{ method: "POST", path: "/api/auth/login", action: "login" },
					{ method: "GET", path: "/api/products", action: "listProducts" },
				],
			},
		});
		expect(saasHtml).toContain("mountSaasUi");
		expect(saasHtml).toContain("Admin");
	});

	it("fails closed on a synthetic or malformed runtime manifest", () => {
		expect(() => manifest({ componentDigest: "synthetic" })).toThrow(
			/provenance/,
		);
		expect(() => manifest({ assetDigests: undefined })).toThrow(/assetDigests/);
		expect(() => manifest({ assets: ["station.js", "station.js"] })).toThrow(
			/assets/,
		);
		expect(() => manifest({ assets: ["station.core.wasm"] })).toThrow(/assets/);
		expect(() =>
			manifest({
				assetDigests: {
					"station.js": `sha256:${"b".repeat(64)}`,
					extra: `sha256:${"d".repeat(64)}`,
				},
			}),
		).toThrow(/assetDigests/);
	});
});

describe("createBrowserWitStationHost", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function stubRuntimeHost(assets: {
		readonly [name: string]: Uint8Array<ArrayBuffer>;
	}) {
		const sha = (bytes: Uint8Array) =>
			`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
		const runtimeManifest = {
			schemaVersion: "hobo.browser-wit-runtime/v1",
			entryModule: "station.js",
			componentDigest: `sha256:${"a".repeat(64)}`,
			sourceDigest: `sha256:${"d".repeat(64)}`,
			buildDigest: `sha256:${"e".repeat(64)}`,
			witWorld: "hobo:try/browser-station@0.1.0",
			toolchain: { jco: "1.24.3", componentizeJs: "0.21.0", esbuild: "0.25.0" },
			assets: Object.keys(assets),
			assetDigests: Object.fromEntries(
				Object.entries(assets).map(([name, bytes]) => [name, sha(bytes)]),
			),
		};
		const requested: string[] = [];
		vi.stubGlobal("document", { baseURI: "https://example.test/HoBo/" });
		vi.stubGlobal("fetch", async (url: URL) => {
			const name = url.pathname.split("/").at(-1) ?? "";
			requested.push(name);
			if (name === "manifest.json") {
				return new Response(JSON.stringify(runtimeManifest));
			}
			const bytes = assets[name];
			return bytes === undefined
				? new Response("missing", { status: 404 })
				: new Response(bytes);
		});
		return requested;
	}

	it("loads only the entry module and core wasm in parallel and embeds verified bytes", async () => {
		const readBlob = globalThis.fetch;
		const requested = stubRuntimeHost({
			"station.js": new TextEncoder().encode(
				"export const $init = Promise.resolve();",
			),
			"station.core.wasm": new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
		});

		const fetchAsset = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: URL) => {
			const response = await fetchAsset(url);
			if (url.pathname.endsWith("station.js")) {
				expect(requested).toContain("station.core.wasm");
			}
			return response;
		});

		const host = await createBrowserWitStationHost({
			assetBaseUrl: "/HoBo/examples/runtime",
			exampleId: "hello-counter",
			title: "Hello Counter",
			ui: "counter",
			stationId: "station:browser:test",
			targetLabel: "Browser WASM",
			runtime: counterRuntime,
		});
		try {
			const html = await (await readBlob(host.url)).text();
			expect(html).toContain('"base64":"AGFzbQEAAAA="');
		} finally {
			host.revoke();
		}

		expect(requested.sort()).toEqual([
			"manifest.json",
			"station.core.wasm",
			"station.js",
		]);
		expect(host.evidence.componentDigest).toBe(`sha256:${"a".repeat(64)}`);
	});

	it("keeps verified Wasm out of the frame document and preserves each asset name and bytes", async () => {
		const readBlob = globalThis.fetch;
		const assets = {
			"station.core.wasm": new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
			"station.core2.wasm": new Uint8Array([0, 128, 255]),
		};
		stubRuntimeHost({
			"station.js": new TextEncoder().encode("export {};"),
			...assets,
		});
		const host = await createBrowserWitStationHost(
			{
				assetBaseUrl: "/HoBo/examples/runtime",
				exampleId: "hello-counter",
				title: "Hello Counter",
				ui: "counter",
				stationId: "station:browser:test",
				targetLabel: "Browser WASM",
				runtime: counterRuntime,
			},
			"frame",
		);
		try {
			const html = await (await readBlob(host.url)).text();
			expect(html).toContain('"wasmAssets":null');
			expect(html).not.toContain("AGFzbQEAAAA=");
			const verified = await host.frameAssets;
			if (!verified || verified instanceof Error)
				throw new Error("Expected verified frame assets");
			expect(verified.map((asset) => asset.name)).toEqual(Object.keys(assets));
			for (const [name, bytes] of Object.entries(assets)) {
				const blob = verified.find((asset) => asset.name === name)?.blob;
				expect(blob?.type).toBe("application/wasm");
				expect(await blob?.arrayBuffer()).toEqual(bytes.buffer);
			}
		} finally {
			host.revoke();
		}
	});

	it("starts the frame while Wasm is pending and rejects a late digest failure", async () => {
		stubRuntimeHost({
			"station.js": new TextEncoder().encode("export {};"),
			"station.core.wasm": new Uint8Array([0, 97, 115, 109]),
		});
		const fetchAsset = globalThis.fetch;
		const pending = Promise.withResolvers<Response>();
		vi.stubGlobal("fetch", (url: URL) =>
			url.pathname.endsWith(".wasm") ? pending.promise : fetchAsset(url),
		);
		const timer = vi.fn();
		vi.stubGlobal(
			"window",
			Object.assign(new EventTarget(), {
				setTimeout: timer,
				clearTimeout: vi.fn(),
			}),
		);
		const stationId = "station:browser:test";
		const host = await createBrowserWitStationHost(
			{
				assetBaseUrl: "/HoBo/examples/runtime",
				exampleId: "hello-counter",
				title: "Hello Counter",
				ui: "counter",
				stationId,
				targetLabel: "Browser WASM",
				runtime: counterRuntime,
			},
			"frame",
		);
		try {
			const frame = { src: "", contentWindow: null };
			const ready = waitForStation(frame, stationId, host);
			expect(frame.src).toBe(host.url);
			expect(timer).not.toHaveBeenCalled();
			pending.resolve(new Response(new Uint8Array([9])));
			await expect(ready).rejects.toThrow("digest mismatch: station.core.wasm");
			expect(timer).not.toHaveBeenCalled();
		} finally {
			host.revoke();
		}
	});

	it.each(["station.js", "station.core.wasm"])(
		"rejects a digest mismatch for %s",
		async (name) => {
			stubRuntimeHost({
				"station.js": new TextEncoder().encode(
					"export const $init = Promise.resolve();",
				),
				"station.core.wasm": new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
			});
			const realFetch = globalThis.fetch;
			vi.stubGlobal("fetch", async (url: URL) =>
				url.pathname.endsWith(name)
					? new Response(new Uint8Array([9]))
					: realFetch(url),
			);

			await expect(
				createBrowserWitStationHost({
					assetBaseUrl: "/HoBo/examples/runtime",
					exampleId: "hello-counter",
					title: "Hello Counter",
					ui: "counter",
					stationId: "station:browser:test",
					targetLabel: "Browser WASM",
					runtime: counterRuntime,
				}),
			).rejects.toThrow(`digest mismatch: ${name}`);
		},
	);
});

describe("browserWitRuntimeAvailable", () => {
	it("is false when the Pages host 404s the manifest", async () => {
		const fetchImpl = (async () =>
			new Response("missing", { status: 404 })) as typeof fetch;
		await expect(
			browserWitRuntimeAvailable(
				"https://example.test/HoBo/examples/runtime",
				fetchImpl,
			),
		).resolves.toBe(false);
	});

	it("is true when the manifest is published", async () => {
		const fetchImpl = (async () =>
			new Response("{}", { status: 200 })) as typeof fetch;
		await expect(
			browserWitRuntimeAvailable("/HoBo/examples/runtime", fetchImpl),
		).resolves.toBe(true);
	});
});
