import { describe, expect, it, vi } from "vitest";
import {
	type AsyncKvPort,
	createBindleKvScope,
} from "../src/bindle-kv-host.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: { name: "web", kind: "web", declaredAllow: [], dependsOn: ["kv"] },
		sessions: {
			name: "sessions",
			kind: "kv",
			declaredAllow: ["get", "set"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "sessions" }],
};
type MutableKvPort = {
	get: AsyncKvPort["get"];
	set: AsyncKvPort["set"];
	delete: AsyncKvPort["delete"];
};
function fixture() {
	const data = new Map<string, Uint8Array>();
	const port: MutableKvPort = {
		get: vi.fn<AsyncKvPort["get"]>(async (key) => ({
			status: "ok",
			value: data.get(key),
		})),
		set: vi.fn<AsyncKvPort["set"]>(async (key, value) => {
			data.set(key, value);
			return { status: "ok", value: undefined };
		}),
		delete: vi.fn<AsyncKvPort["delete"]>(async (key) => {
			data.delete(key);
			return { status: "ok", value: undefined };
		}),
	};
	return { data, port };
}
const options = { maxInFlight: 1, timeoutMs: 50, verify: () => true };

describe("provider-neutral asynchronous Bindle key-value scope", () => {
	it("enforces the named grant and isolates supplied and returned bytes", async () => {
		const f = fixture();
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		const input = new Uint8Array([1, 2]);
		expect(await scope.store.set("one", input)).toEqual({
			status: "ok",
			value: undefined,
		});
		input[0] = 9;
		const result = await scope.store.get("one");
		expect(result).toEqual({ status: "ok", value: new Uint8Array([1, 2]) });
		if (result.status !== "ok" || !result.value)
			throw new Error("missing value");
		result.value[0] = 8;
		expect(f.data.get("one")).toEqual(new Uint8Array([1, 2]));
		expect(await scope.store.delete("one")).toEqual({
			status: "denied",
			code: "forbidden",
		});
		expect(f.port.delete).not.toHaveBeenCalled();
		expect(await scope.wit.get("one")).toEqual({
			tag: "ok",
			val: new Uint8Array([1, 2]),
		});
		expect(await scope.wit.delete("one")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
	});
	it("keeps capacity occupied after a timed-out dispatch until it settles", async () => {
		const f = fixture();
		let finish: (result: { status: "ok"; value: undefined }) => void = () => {};
		f.port.set = vi.fn(
			() =>
				new Promise<{ status: "ok"; value: undefined }>((resolve) => {
					finish = resolve;
				}),
		);
		const scope = createBindleKvScope(graph, "sessions", f.port, {
			...options,
			timeoutMs: 10,
		});
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
		});
		expect(await scope.wit.set("one", new Uint8Array([1]))).toEqual({
			tag: "denied",
			val: "capacity-exhausted",
		});
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
		finish({ status: "ok", value: undefined });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect((await scope.store.get("one")).status).toBe("ok");
	});
	it("returns unknown for a write when authority is revoked after dispatch", async () => {
		const f = fixture();
		let finish: (result: { status: "ok"; value: undefined }) => void = () => {};
		f.port.set = vi.fn(
			() =>
				new Promise<{ status: "ok"; value: undefined }>((resolve) => {
					finish = resolve;
				}),
		);
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		const pending = scope.store.set("one", new Uint8Array([1]));
		scope.revoke();
		finish({ status: "ok", value: undefined });
		expect(await pending).toEqual({ status: "unknown" });
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "forbidden",
		});
	});
	it("bounds reentrant verification and denies malformed provider replies", async () => {
		const f = fixture();
		let nested: Promise<unknown> | undefined;
		let scope: ReturnType<typeof createBindleKvScope>;
		scope = createBindleKvScope(graph, "sessions", f.port, {
			...options,
			verify: () => {
				nested = scope.store.get("nested");
				return true;
			},
		});
		expect((await scope.store.get("one")).status).toBe("ok");
		expect(await nested).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
		f.port.get = vi.fn(async () => ({ status: "ok" }) as never);
		const malformed = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await malformed.store.get("one")).toEqual({
			status: "denied",
			code: "unavailable",
		});
	});
	it("preserves a bounded provider reconciliation identity", async () => {
		const f = fixture();
		f.port.set = vi.fn<AsyncKvPort["set"]>(async () => ({
			status: "unknown",
			operation: { requestId: "request-1", fingerprint: "digest-1" },
		}));
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
			operation: { requestId: "request-1", fingerprint: "digest-1" },
		});
		expect(await scope.wit.set("one", new Uint8Array([1]))).toEqual({
			tag: "unknown",
			val: { requestId: "request-1", fingerprint: "digest-1" },
		});
	});
	it("quarantines capacity when a provider throws after it is called", async () => {
		const f = fixture();
		f.port.set = vi.fn(() => {
			throw new Error("lost dispatch");
		});
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
		});
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
	});
	it("does not execute a provider promise constructor accessor", async () => {
		const f = fixture();
		let called = false;
		const pending = Promise.resolve({
			status: "ok" as const,
			value: undefined,
		});
		Object.defineProperty(pending, "constructor", {
			get() {
				called = true;
				throw new Error("unexpected accessor");
			},
		});
		f.port.set = () => pending;
		const scope = createBindleKvScope(graph, "sessions", f.port, options);
		expect(await scope.store.set("one", new Uint8Array([1]))).toEqual({
			status: "unknown",
		});
		expect(called).toBe(false);
		expect(await scope.store.get("one")).toEqual({
			status: "denied",
			code: "capacity-exhausted",
		});
	});
});
