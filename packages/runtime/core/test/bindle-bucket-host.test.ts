import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createBindleBucketScope } from "../src/bindle-bucket-host.js";
import type { AsyncKvPort } from "../src/bindle-kv-host.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			name: "web",
			kind: "web",
			declaredAllow: [],
			dependsOn: ["bucket", "bucket"],
		},
		images: {
			name: "images",
			kind: "bucket",
			declaredAllow: ["read", "write"],
			dependsOn: [],
		},
		archive: {
			name: "archive",
			kind: "bucket",
			declaredAllow: ["read", "write", "delete"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "images" },
		{ from: "web", to: "archive" },
	],
};
function fixture() {
	const data = new Map<string, Uint8Array>();
	const port: AsyncKvPort = {
		get: vi.fn(async (key) => ({ status: "ok", value: data.get(key) })),
		set: vi.fn(async (key, value) => {
			data.set(key, value);
			return { status: "ok", value: undefined };
		}),
		delete: vi.fn(async (key) => {
			data.delete(key);
			return { status: "ok", value: undefined };
		}),
	};
	return { data, port };
}
const object = (name: string, body = new Uint8Array([1, 2, 3])) => ({
	name,
	contentType: "application/octet-stream",
	digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
	size: body.byteLength,
	body,
});
const options = { maxInFlight: 2, timeoutMs: 100, verify: () => true };
describe("scoped bucket objects backed by an asynchronous byte store", () => {
	it("isolates named buckets and validates content and metadata", async () => {
		const f = fixture();
		const images = createBindleBucketScope(graph, "images", f.port, options);
		const archive = createBindleBucketScope(graph, "archive", f.port, options);
		const first = object("logo");
		expect(await images.store.write(first)).toEqual({
			status: "ok",
			value: undefined,
		});
		first.body[0] = 9;
		expect(await images.store.read("logo")).toEqual({
			status: "ok",
			value: object("logo"),
		});
		expect(await images.wit.read("logo")).toEqual({
			tag: "ok",
			val: { ...object("logo"), size: 3n },
		});
		expect(await images.wit.read("missing")).toEqual({
			tag: "ok",
			val: undefined,
		});
		expect(await archive.store.read("logo")).toEqual({
			status: "ok",
			value: undefined,
		});
		expect(await images.store.delete("logo")).toEqual({
			status: "denied",
			code: "forbidden",
		});
		expect(f.port.delete).not.toHaveBeenCalled();
		expect(
			await images.store.write({
				...object("bad"),
				digest: `sha256:${"a".repeat(64)}`,
			}),
		).toEqual({ status: "denied", code: "invalid-argument" });
		expect(f.port.set).toHaveBeenCalledTimes(1);
	});
	it("rejects corrupt objects and unavailable authority before disclosure", async () => {
		const f = fixture();
		let disclose = true;
		const scope = createBindleBucketScope(graph, "images", f.port, {
			...options,
			verify: ({ phase }) => phase !== "disclose" || disclose,
		});
		await scope.store.write(object("logo"));
		const key = [...f.data.keys()][0];
		if (!key) throw new Error("missing object key");
		f.data.set(
			key,
			new TextEncoder().encode('{"name":"logo","body":"not-base64"}'),
		);
		expect(await scope.store.read("logo")).toEqual({
			status: "denied",
			code: "unavailable",
		});
		disclose = false;
		expect(await scope.store.read("logo")).toEqual({
			status: "denied",
			code: "unavailable",
		});
		scope.revoke();
		expect(await scope.store.read("logo")).toEqual({
			status: "denied",
			code: "forbidden",
		});
	});
	it("preserves uncertain mutation outcomes and declared size bounds", async () => {
		const f = fixture();
		const port: AsyncKvPort = {
			...f.port,
			set: async () => ({
				status: "unknown",
				operation: { requestId: "r", fingerprint: "f" },
			}),
		};
		const scope = createBindleBucketScope(graph, "images", port, options);
		expect(await scope.store.write(object("one"))).toEqual({
			status: "unknown",
			operation: { requestId: "r", fingerprint: "f" },
		});
		const value = object("one");
		expect(
			await scope.wit.write({ ...value, size: BigInt(value.size) }),
		).toEqual({ tag: "unknown", val: { requestId: "r", fingerprint: "f" } });
		expect(await scope.wit.write({ ...value, size: 20_481n })).toEqual({
			tag: "denied",
			val: "invalid-argument",
		});
		expect(await scope.wit.delete("one")).toEqual({
			tag: "denied",
			val: "forbidden",
		});
		expect(
			await scope.store.write(object("large", new Uint8Array(20_481))),
		).toEqual({ status: "denied", code: "invalid-argument" });
	});
	it("attests the exact namespace and both phases of each operation", async () => {
		const f = fixture();
		const claims: Array<{
			operation: string;
			name: string;
			phase: string;
			namespace: string;
			storageKey: string;
			layout: string;
		}> = [];
		const scope = createBindleBucketScope(graph, "archive", f.port, {
			...options,
			verify: (claim) => {
				claims.push(claim);
				return claim.port === f.port && claim.grant.resourceName === "archive";
			},
		});
		await scope.store.write(object("logo"));
		await scope.store.read("logo");
		expect(claims.map(({ operation, phase }) => [operation, phase])).toEqual([
			["write", "dispatch"],
			["write", "disclose"],
			["read", "dispatch"],
			["read", "disclose"],
		]);
		expect(
			claims.every(
				(claim) =>
					claim.layout === "hobo-bucket-v1" &&
					claim.name === "logo" &&
					claim.storageKey.startsWith(claim.namespace),
			),
		).toBe(true);
	});
});
