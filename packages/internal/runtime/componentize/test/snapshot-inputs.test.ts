import { describe, expect, it } from "vitest";

import { pinSnapshotInputs } from "../src/snapshot-inputs.js";

const text = (value: string) => [value.length, ...Buffer.from(value)];
const section = (id: number, entries: readonly (readonly number[])[]) => {
	const content = [entries.length, ...entries.flat()];
	const { length } = content;
	return [id, (length & 0x7f) | 0x80, length >> 7, ...content];
};
const functionImport = (name: string, type: number) => [
	...text("env"),
	...text(name),
	0,
	type,
];
const body = (...code: number[]) => [code.length + 2, 0, ...code, 0x0b];

const TYPES = section(1, [
	[0x60, 2, 0x7f, 0x7f, 1, 0x7f],
	[0x60, 3, 0x7f, 0x7e, 0x7f, 1, 0x7f],
	[0x60, 0, 1, 0x7f],
	[0x60, 0, 0],
]);
const INPUTS = { clockSeconds: 0, randomSeed: 0n };
const HEADER = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];

function wasiModule(...extra: number[]): Uint8Array<ArrayBuffer> {
	const wasi = (name: string, type: number) => [
		...text("wasi_snapshot_preview1"),
		...text(name),
		0,
		type,
	];
	return Uint8Array.from([
		...HEADER,
		...TYPES,
		...section(2, [
			wasi("random_get", 0),
			functionImport("untouched", 2),
			wasi("clock_time_get", 1),
		]),
		...section(3, [[2], [2], [2], [3]]),
		...section(5, [[0, 1]]),
		...section(6, [[0x7f, 1, 0x41, 0, 0x0b]]),
		...section(7, [
			[...text("memory"), 2, 0],
			[...text("random"), 0, 3],
			[...text("clock"), 0, 4],
			[...text("untouched"), 0, 5],
			[...text("snapshot"), 0, 6],
		]),
		...section(10, [
			body(0x41, 0, 0x41, 4, 0x10, 0),
			body(0x41, 0, 0x42, 0, 0x41, 8, 0x10, 2),
			body(...extra, 0x10, 1),
			body(),
		]),
	]);
}

describe("pinSnapshotInputs", () => {
	it("answers clock and random calls without the host and keeps other imports", async () => {
		const host = () => {
			throw new Error("host input reached");
		};
		const { instance } = await WebAssembly.instantiate(
			Uint8Array.from(
				pinSnapshotInputs(wasiModule(), {
					clockSeconds: 1_767_225_600,
					randomSeed: 7n,
				}),
			),
			{
				wasi_snapshot_preview1: { random_get: host, clock_time_get: host },
				env: { untouched: () => 7 },
			},
		);
		const { memory: guestMemory } = instance.exports;
		if (!(guestMemory instanceof WebAssembly.Memory))
			throw new Error("expected an exported memory");
		const call = (name: string) => {
			const exported = instance.exports[name];
			return exported instanceof Function ? exported() : undefined;
		};
		expect([call("random"), call("clock"), call("untouched")]).toEqual([
			0, 0, 7,
		]);
		const memory = new DataView(guestMemory.buffer);
		const firstRandom = memory.getUint32(0, true);
		const firstClock = memory.getBigUint64(8, true);
		expect(firstRandom).not.toBe(0);
		expect(memory.getUint32(4, true)).toBe(0);
		expect(firstClock).toBe(1_767_225_600_000_001_000n);
		call("random");
		call("clock");
		expect(memory.getUint32(0, true)).not.toBe(firstRandom);
		expect(memory.getBigUint64(8, true) - firstClock).toBe(1_000n);
	});

	it("returns to the host once the snapshot export has run", async () => {
		const { instance } = await WebAssembly.instantiate(
			Uint8Array.from(pinSnapshotInputs(wasiModule(), INPUTS, "snapshot")),
			{
				wasi_snapshot_preview1: {
					random_get: (pointer: number, length: number) => pointer + length,
					clock_time_get: () => 9,
				},
				env: { untouched: () => 7 },
			},
		);
		const call = (name: string) => {
			const exported = instance.exports[name];
			return exported instanceof Function ? exported() : undefined;
		};
		expect([call("random"), call("clock")]).toEqual([0, 0]);
		call("snapshot");
		expect([call("random"), call("clock")]).toEqual([4, 9]);
	});

	it("answers component clock and random imports without the host", async () => {
		const host = () => {
			throw new Error("host input reached");
		};
		const clocks = "wasi:clocks/monotonic-clock@0.2.3";
		const wall = "wasi:clocks/wall-clock@0.2.3";
		const random = "wasi:random/random@0.2.3";
		const component = Uint8Array.from([
			...HEADER,
			...section(1, [
				[0x60, 0, 1, 0x7e],
				[0x60, 1, 0x7f, 0],
				[0x60, 2, 0x7e, 0x7f, 0],
				[0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
			]),
			...section(2, [
				[...text(clocks), ...text("now"), 0, 0],
				[...text(clocks), ...text("subscribe-duration"), 0, 0],
				[...text(wall), ...text("now"), 0, 1],
				[...text(random), ...text("get-random-bytes"), 0, 2],
				[...text("env"), ...text("table"), 1, 0x70, 0, 1],
				[...text("env"), ...text("memory"), 2, 1, 1, 2],
				[...text("env"), ...text("base"), 3, 0x7f, 0],
			]),
			...section(3, [[3], [0], [1], [2]]),
			...section(6, [[0x7f, 1, 0x41, 0, 0x0b]]),
			...section(7, [
				[...text("cabi_realloc"), 0, 4],
				[...text("monotonic"), 0, 5],
				[...text("wall"), 0, 6],
				[...text("random"), 0, 7],
			]),
			...section(10, [
				body(0x23, 0),
				body(0x10, 0),
				body(0x20, 0, 0x10, 2),
				body(0x20, 0, 0x20, 1, 0x10, 3),
			]),
		]);
		const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
		const { instance } = await WebAssembly.instantiate(
			Uint8Array.from(
				pinSnapshotInputs(component, { clockSeconds: 60, randomSeed: 7n }),
			),
			{
				[clocks]: { now: host, "subscribe-duration": host },
				[wall]: { now: host },
				[random]: { "get-random-bytes": host },
				env: {
					memory,
					table: new WebAssembly.Table({ element: "anyfunc", initial: 1 }),
					base: 64,
				},
			},
		);
		const call = (name: string, ...args: (number | bigint)[]) => {
			const exported = instance.exports[name];
			return exported instanceof Function ? exported(...args) : undefined;
		};
		const view = new DataView(memory.buffer);
		expect(call("monotonic")).toBe(1_000n);
		call("wall", 0);
		expect(view.getBigUint64(0, true)).toBe(60n);
		expect(view.getUint32(8, true)).toBe(2_000);
		call("random", 8n, 16);
		expect([view.getUint32(16, true), view.getUint32(20, true)]).toEqual([
			64, 8,
		]);
		expect(view.getBigUint64(64, true)).not.toBe(0n);
		expect(view.getBigUint64(72, true)).toBe(0n);
	});

	it.each([
		[
			"float constants",
			[0x43, 0, 0, 0x10, 0, 0x1a, 0x44, ...Array(8).fill(0x10), 0x1a],
		],
		["a branch table", [0x02, 0x40, 0x41, 0, 0x0e, 1, 0, 0, 0x0b]],
		["a typed select", [0x41, 1, 0x41, 2, 0x41, 0, 0x1c, 1, 0x7f, 0x1a]],
		["a saturating truncation", [0x43, 0, 0, 0, 0, 0xfc, 0, 0x1a]],
		["a memory copy", [0x41, 0, 0x41, 0, 0x41, 0, 0xfc, 10, 0, 0]],
		["a memory fill", [0x41, 0, 0x41, 0, 0x41, 0, 0xfc, 11, 0]],
		["a null reference", [0xd0, 0x70, 0xd1, 0x1a]],
		["a vector constant", [0xfd, 12, ...Array(16).fill(0x10), 0x1a]],
		["a vector load", [0x41, 0, 0xfd, 0, 4, 0x10, 0x1a]],
		["a vector lane read", [0x41, 0, 0xfd, 0, 4, 0, 0xfd, 21, 15, 0x1a]],
		[
			"a vector lane load",
			[0x41, 0, 0x41, 0, 0xfd, 15, 0xfd, 84, 0, 0x10, 3, 0x1a],
		],
	])("finds the pinned call after %s", async (_, code) => {
		const { instance } = await WebAssembly.instantiate(
			Uint8Array.from(
				pinSnapshotInputs(
					wasiModule(...code, 0x41, 0, 0x41, 4, 0x10, 0, 0x1a),
					INPUTS,
				),
			),
			{
				wasi_snapshot_preview1: {
					random_get: () => {
						throw new Error("host input reached");
					},
					clock_time_get: () => 0,
				},
				env: { untouched: () => 7 },
			},
		);
		const { untouched } = instance.exports;
		expect(untouched instanceof Function && untouched()).toBe(7);
	});

	it("refuses inputs, imports and instructions it does not know", () => {
		const importing = (entry: readonly number[]) =>
			Uint8Array.from([...HEADER, ...TYPES, ...section(2, [entry])]);
		const refusal = (module: Uint8Array, wizerInit?: string) => () =>
			pinSnapshotInputs(module, INPUTS, wizerInit);
		expect(
			refusal(
				importing([
					...text("wasi:random/insecure@0.2.3"),
					...text("get-insecure-random-u64"),
					0,
					2,
				]),
			),
		).toThrow("unpinned_runtime: wasi:random/insecure@0.2.3#get-insecure");
		expect(
			refusal(importing([...text("env"), ...text("tag"), 4, 0, 0])),
		).toThrow("unpinned_runtime: import 4");
		expect(refusal(Uint8Array.from(HEADER))).toThrow(
			"unpinned_runtime: no section 2",
		);
		expect(refusal(Uint8Array.from([...HEADER, 2]))).toThrow(
			"unpinned_runtime: truncated module",
		);
		expect(refusal(wasiModule(), "missing")).toThrow(
			"unpinned_runtime: no export missing",
		);
		expect(refusal(wasiModule(0xfc, 18))).toThrow("unpinned_runtime: bulk 18");
	});

	it("refuses a runtime it cannot pin", () => {
		expect(() =>
			pinSnapshotInputs(
				Uint8Array.from([
					...HEADER,
					...TYPES,
					...section(2, [functionImport("untouched", 2)]),
				]),
				INPUTS,
			),
		).toThrow("componentize.real.unpinned_runtime");
		expect(() => pinSnapshotInputs(wasiModule(0xff), INPUTS)).toThrow(
			"componentize.real.unpinned_runtime: opcode ff",
		);
	});
});
