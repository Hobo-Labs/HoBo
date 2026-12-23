import { describe, expect, it } from "vitest";

import { pinSnapshotInputs } from "../src/snapshot-inputs.js";

const text = (value: string) => [value.length, ...Buffer.from(value)];
const section = (id: number, entries: readonly (readonly number[])[]) => {
	const content = [entries.length, ...entries.flat()];
	return [id, content.length, ...content];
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
		expect(firstClock).toBe(1_767_225_600_001_000_000n);
		call("random");
		call("clock");
		expect(memory.getUint32(0, true)).not.toBe(firstRandom);
		expect(memory.getBigUint64(8, true) - firstClock).toBe(1_000_000n);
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
