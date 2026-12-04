import { expect, it, vi } from "vitest";
import {
	BINDLE_BUCKET_WIT_INTERFACE,
	createBindleBucketScope,
} from "../src/bindle-bucket-host.js";
import {
	type AsyncKvPort,
	BINDLE_KV_WIT_INTERFACE,
	createBindleKvScope,
	instantiateBindleKvAsync,
} from "../src/bindle-kv-host.js";
import {
	type BindleStorageAsyncImports,
	instantiateBindleStorageAsync,
} from "../src/bindle-storage-component.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			name: "web",
			kind: "web",
			declaredAllow: [],
			dependsOn: ["kv", "bucket"],
		},
		sessions: {
			name: "sessions",
			kind: "kv",
			declaredAllow: ["get", "set"],
			dependsOn: [],
		},
		assets: {
			name: "assets",
			kind: "bucket",
			declaredAllow: ["read", "write"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "sessions" },
		{ from: "web", to: "assets" },
	],
};
function fixture(port?: AsyncKvPort) {
	const storage = new Map<string, Uint8Array>();
	const underlying: AsyncKvPort = port ?? {
		get: async (key) => ({ status: "ok", value: storage.get(key) }),
		set: async (key, value) => {
			storage.set(key, value);
			return { status: "ok", value: undefined };
		},
		delete: async (key) => {
			storage.delete(key);
			return { status: "ok", value: undefined };
		},
	};
	const options = { maxInFlight: 2, timeoutMs: 1000, verify: () => true };
	return {
		kv: createBindleKvScope(graph, "sessions", underlying, options),
		bucket: createBindleBucketScope(graph, "assets", underlying, options),
	};
}
const component = {
	digest: `sha256:${"a".repeat(64)}`,
	imports: [BINDLE_KV_WIT_INTERFACE, BINDLE_BUCKET_WIT_INTERFACE],
	instantiate: () => "ready",
};

it("requires both exact imports and verifies both registered scopes", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		for (const imports of [
			[BINDLE_KV_WIT_INTERFACE],
			[BINDLE_BUCKET_WIT_INTERFACE],
			[...component.imports, "hobo:blobstore/store@0.2.0"],
		]) {
			await expect(
				instantiateBindleStorageAsync(kv.wit, bucket.wit, {
					component: { ...component, imports },
					verify: () => true,
				}),
			).rejects.toThrow("bindle_storage.async_interface_unverified");
		}
		await expect(
			instantiateBindleStorageAsync(
				kv.wit,
				{ ...bucket.wit },
				{ component, verify: () => true },
			),
		).rejects.toThrow("bindle_storage.invalid_component");
		await expect(
			instantiateBindleStorageAsync(kv.wit, bucket.wit, {
				component,
				verify: () => false,
			}),
		).rejects.toThrow("bindle_storage.async_component_unverified");
		const factory = vi.fn((_imports: BindleStorageAsyncImports) => "ready");
		expect(
			await instantiateBindleStorageAsync(kv.wit, bucket.wit, {
				component: { ...component, instantiate: factory },
				verify: (candidate, hosts) =>
					candidate.instantiate === factory &&
					hosts.kv === kv.wit &&
					hosts.bucket === bucket.wit,
			}),
		).toEqual({ status: "started", value: "ready" });
		expect(factory.mock.calls[0]?.[0]).toMatchObject({
			[BINDLE_KV_WIT_INTERFACE]: kv.wit,
			[BINDLE_BUCKET_WIT_INTERFACE]: bucket.wit,
		});
	} finally {
		vi.unstubAllGlobals();
	}
});

it("fences both scopes after an unresolved start and rejects concurrent starts", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const { kv, bucket } = fixture();
		const stuck = {
			...component,
			instantiate: async () => {
				await new Promise(() => {});
				return "ready";
			},
		};
		const pending = instantiateBindleStorageAsync(kv.wit, bucket.wit, {
			component: stuck,
			verify: () => true,
			timeoutMs: 20,
		});
		expect(
			await instantiateBindleKvAsync(kv.wit, {
				component: { ...component, imports: [BINDLE_KV_WIT_INTERFACE] },
				verify: () => true,
			}),
		).toEqual({ status: "busy" });
		expect(await pending).toEqual({ status: "unknown" });
		expect(await kv.wit.get("x")).toEqual({ tag: "denied", val: "forbidden" });
		expect(await bucket.wit.read("x")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(
			await instantiateBindleStorageAsync(kv.wit, bucket.wit, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "unknown" });
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps a late mutation unknown when either startup scope is unresolved", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	let settle: (value: { status: "ok"; value: undefined }) => void = () => {};
	const port: AsyncKvPort = {
		get: async () => ({ status: "ok", value: undefined }),
		set: () =>
			new Promise((resolve) => {
				settle = resolve;
			}),
		delete: async () => ({ status: "ok", value: undefined }),
	};
	try {
		const { kv, bucket } = fixture(port);
		let mutation: Promise<unknown> | undefined;
		const result = await instantiateBindleStorageAsync(kv.wit, bucket.wit, {
			component: {
				...component,
				instantiate: () => {
					mutation = kv.wit.set("session", new Uint8Array([1]));
					return "ready";
				},
			},
			verify: () => true,
		});
		expect(result).toEqual({ status: "unknown" });
		settle({ status: "ok", value: undefined });
		expect(await mutation).toEqual({ tag: "unknown", val: undefined });
		expect(await bucket.wit.read("file")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
	} finally {
		vi.unstubAllGlobals();
	}
});
