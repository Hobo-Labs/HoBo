const HEADER_BYTES = 8;
const SECTION = {
	type: 1,
	import: 2,
	function: 3,
	global: 6,
	export: 7,
	code: 10,
};
const I32 = 0x7f;
const I64 = 0x7e;
const CLOCK_STEP = 1_000_000n;
const SECOND = 1_000_000_000n;
const STREAM_MULTIPLIER = 6_364_136_223_846_793_005n;
const STREAM_INCREMENT = 1_442_695_040_888_963_407n;
const WIZER_HOST = /^wasi_snapshot_preview1#/u;
const HOST_INPUT = /^wasi:(?:clocks|random)\/|#(?:clock_|random_)/u;
const HOST_WAIT = /^wasi:clocks\/monotonic-clock@[^#]+#subscribe-/u;

interface Section {
	readonly id: number;
	readonly payload: Uint8Array;
}

export interface SnapshotInputs {
	readonly clockSeconds: number;
	readonly randomSeed: bigint;
}

interface PinContext {
	readonly epochSeconds: bigint;
	readonly elapsed: readonly number[];
	readonly nextRandom: readonly number[];
	readonly exportedFunction: (name: string) => number;
}

interface PinnedImport {
	readonly name: RegExp;
	readonly parameters: number;
	readonly locals?: readonly number[];
	readonly body: (context: PinContext) => readonly number[];
}

const PINNED_IMPORTS: readonly PinnedImport[] = [
	{
		name: /^wasi_snapshot_preview1#random_get$/u,
		parameters: 2,
		body: ({ nextRandom }) => [...fillRandom(0, 1, nextRandom), 0x41, 0],
	},
	{
		name: /^wasi_snapshot_preview1#clock_time_get$/u,
		parameters: 3,
		body: ({ epochSeconds, elapsed }) => [
			...[0x20, 2, ...elapsed, 0x42, ...signed(epochSeconds * SECOND), 0x7c],
			...[0x37, 0, 0, 0x41, 0],
		],
	},
	{
		name: /^wasi:clocks\/monotonic-clock@0\.2\.\d+#now$/u,
		parameters: 0,
		body: ({ elapsed }) => elapsed,
	},
	{
		name: /^wasi:clocks\/wall-clock@0\.2\.\d+#now$/u,
		parameters: 1,
		locals: [1, I64],
		body: ({ epochSeconds, elapsed }) => [
			...[...elapsed, 0x21, 1],
			...[0x20, 0, 0x20, 1, 0x42, ...signed(SECOND), 0x80],
			...[0x42, ...signed(epochSeconds), 0x7c, 0x37, 0, 0],
			...[0x20, 0, 0x20, 1, 0x42, ...signed(SECOND), 0x82, 0xa7, 0x36, 0, 8],
		],
	},
	{
		name: /^wasi:random\/random@0\.2\.\d+#get-random-bytes$/u,
		parameters: 2,
		locals: [2, I32],
		body: ({ nextRandom, exportedFunction }) => [
			...[0x20, 0, 0xa7, 0x21, 3],
			...[0x41, 0, 0x41, 0, 0x41, 1, 0x20, 3],
			...[0x10, ...unsigned(exportedFunction("cabi_realloc")), 0x21, 2],
			...[0x20, 1, 0x20, 2, 0x36, 2, 0],
			...[0x20, 1, 0x20, 3, 0x36, 2, 4],
			...fillRandom(2, 3, nextRandom),
		],
	},
];

export function pinSnapshotInputs(
	module: Uint8Array,
	{ clockSeconds, randomSeed }: SnapshotInputs,
	wizerInit?: string,
): Uint8Array {
	const sections = readSections(module);
	const imports = readImports(section(sections, SECTION.import));
	const pinned = imports.functions.flatMap((entry, index) => {
		if (wizerInit !== undefined && !WIZER_HOST.test(entry.name)) return [];
		const pin = PINNED_IMPORTS.find(({ name }) => name.test(entry.name));
		if (pin) return [{ index, type: entry.type, pin }];
		if (HOST_INPUT.test(entry.name) && !HOST_WAIT.test(entry.name))
			throw new Error(`componentize.real.unpinned_runtime: ${entry.name}`);
		return [];
	});
	if (pinned.length === 0)
		throw new Error("componentize.real.unpinned_runtime: no clock or random");

	const functions = section(sections, SECTION.function);
	const declared = new Reader(functions).unsigned();
	const firstPinned = imports.functions.length + declared;
	const globals = section(sections, SECTION.global);
	const clock = imports.globals + new Reader(globals).unsigned();
	const context: PinContext = {
		epochSeconds: BigInt(clockSeconds),
		elapsed: advance(clock, [0x42, ...signed(CLOCK_STEP), 0x7c]),
		nextRandom: advance(clock + 1, [
			...[0x42, ...signed(STREAM_MULTIPLIER), 0x7e],
			...[0x42, ...signed(STREAM_INCREMENT), 0x7c],
		]),
		exportedFunction: (name) =>
			exportedFunction(section(sections, SECTION.export), name).index,
	};
	const release =
		wizerInit === undefined
			? undefined
			: releaseGate(sections, imports, wizerInit, clock + 2);
	const types = pinned.map(({ type }) => type);
	const bodies = pinned.map(({ index, pin }) => [
		...(pin.locals ? [1, ...pin.locals] : [0]),
		...(release ? callUnlessPinned(release.global, index, pin.parameters) : []),
		...pin.body(context),
		0x0b,
	]);
	const rewritten = new Map<number, Uint8Array>([
		[
			SECTION.global,
			appendEntries(globals, [
				[I64, 1, 0x42, 0, 0x0b],
				[I64, 1, 0x42, ...signed(BigInt.asIntN(64, randomSeed)), 0x0b],
				[I32, 1, 0x41, 1, 0x0b],
			]),
		],
	]);
	if (release) {
		types.push(release.type);
		bodies.push([
			...[0, 0x10, ...unsigned(release.function)],
			...[0x41, 0, 0x24, ...unsigned(release.global), 0x0b],
		]);
		rewritten.set(SECTION.export, release.exports(firstPinned + pinned.length));
	}
	rewritten.set(
		SECTION.function,
		appendEntries(functions, types.map(unsigned)),
	);
	rewritten.set(
		SECTION.code,
		redirectCalls(
			section(sections, SECTION.code),
			new Map(
				pinned.map(({ index }, position) => [index, firstPinned + position]),
			),
			bodies,
		),
	);
	return Buffer.concat([
		module.subarray(0, HEADER_BYTES),
		...sections.flatMap(({ id, payload }) => {
			const content = rewritten.get(id) ?? payload;
			return [Uint8Array.from([id, ...unsigned(content.length)]), content];
		}),
	]);
}

function releaseGate(
	sections: readonly Section[],
	imports: ReturnType<typeof readImports>,
	name: string,
	global: number,
) {
	const exports = section(sections, SECTION.export);
	const target = exportedFunction(exports, name);
	const functions = new Reader(section(sections, SECTION.function));
	functions.unsigned();
	let type = functions.unsigned();
	for (let skip = target.index - imports.functions.length; skip > 0; skip--)
		type = functions.unsigned();
	return {
		function: target.index,
		type,
		global,
		exports: (replacement: number) =>
			Buffer.concat([
				exports.subarray(0, target.start),
				Uint8Array.from(unsigned(replacement)),
				exports.subarray(target.end),
			]),
	};
}

function callUnlessPinned(
	global: number,
	imported: number,
	parameters: number,
): readonly number[] {
	const operands = Array.from({ length: parameters }, (_, index) => [
		0x20,
		index,
	]);
	return [
		...[0x23, ...unsigned(global), 0x45, 0x04, 0x40],
		...operands.flat(),
		...[0x10, ...unsigned(imported), 0x0f, 0x0b],
	];
}

function readSections(module: Uint8Array): readonly Section[] {
	const reader = new Reader(module, HEADER_BYTES);
	const sections: Section[] = [];
	while (reader.offset < module.length) {
		const id = reader.byte();
		sections.push({ id, payload: reader.take(reader.unsigned()) });
	}
	return sections;
}

function section(sections: readonly Section[], id: number): Uint8Array {
	const found = sections.find((candidate) => candidate.id === id);
	if (!found)
		throw new Error(`componentize.real.unpinned_runtime: no section ${id}`);
	return found.payload;
}

function readImports(payload: Uint8Array) {
	const reader = new Reader(payload);
	const functions: { name: string; type: number }[] = [];
	let globals = 0;
	for (let count = reader.unsigned(); count > 0; count--) {
		const name = `${reader.name()}#${reader.name()}`;
		const kind = reader.byte();
		if (kind === 0) functions.push({ name, type: reader.unsigned() });
		else if (kind === 1) {
			reader.skip(1);
			reader.limits();
		} else if (kind === 2) reader.limits();
		else if (kind === 3) {
			reader.skip(2);
			globals++;
		} else
			throw new Error(`componentize.real.unpinned_runtime: import ${kind}`);
	}
	return { functions, globals };
}

function exportedFunction(payload: Uint8Array, wanted: string) {
	const reader = new Reader(payload);
	for (let count = reader.unsigned(); count > 0; count--) {
		const name = reader.name();
		const kind = reader.byte();
		const start = reader.offset;
		const index = reader.unsigned();
		if (kind === 0 && name === wanted)
			return { index, start, end: reader.offset };
	}
	throw new Error(`componentize.real.unpinned_runtime: no export ${wanted}`);
}

function appendEntries(
	payload: Uint8Array,
	entries: readonly (readonly number[])[],
): Uint8Array {
	const reader = new Reader(payload);
	const count = reader.unsigned();
	return Buffer.concat([
		Uint8Array.from(unsigned(count + entries.length)),
		payload.subarray(reader.offset),
		Uint8Array.from(entries.flat()),
	]);
}

function redirectCalls(
	payload: Uint8Array,
	redirects: ReadonlyMap<number, number>,
	bodies: readonly (readonly number[])[],
): Uint8Array {
	const reader = new Reader(payload);
	const count = reader.unsigned();
	const parts: Uint8Array[] = [
		Uint8Array.from(unsigned(count + bodies.length)),
	];
	for (let index = 0; index < count; index++) {
		const body = redirectBody(reader.take(reader.unsigned()), redirects);
		parts.push(Uint8Array.from(unsigned(body.length)), body);
	}
	for (const body of bodies)
		parts.push(Uint8Array.from([...unsigned(body.length), ...body]));
	return Buffer.concat(parts);
}

function redirectBody(
	body: Uint8Array,
	redirects: ReadonlyMap<number, number>,
): Uint8Array {
	const reader = new Reader(body);
	for (let locals = reader.unsigned(); locals > 0; locals--) {
		reader.unsigned();
		reader.skip(1);
	}
	const parts: Uint8Array[] = [];
	let copied = 0;
	while (reader.offset < body.length) {
		const opcode = reader.byte();
		const operand = reader.offset;
		if (opcode === 0x10 || opcode === 0x12 || opcode === 0xd2) {
			const target = redirects.get(reader.unsigned());
			if (target === undefined) continue;
			parts.push(
				body.subarray(copied, operand),
				Uint8Array.from(unsigned(target)),
			);
			copied = reader.offset;
		} else reader.operands(opcode);
	}
	return copied === 0 ? body : Buffer.concat([...parts, body.subarray(copied)]);
}

function advance(global: number, step: readonly number[]): readonly number[] {
	const index = unsigned(global);
	return [0x23, ...index, ...step, 0x24, ...index, 0x23, ...index];
}

function fillRandom(
	pointer: number,
	remaining: number,
	nextRandom: readonly number[],
): readonly number[] {
	return [
		...[0x02, 0x40, 0x03, 0x40, 0x20, remaining, 0x45, 0x0d, 1],
		...[0x20, pointer, ...nextRandom, 0x42, 56, 0x88, 0xa7, 0x3a, 0, 0],
		...[0x20, pointer, 0x41, 1, 0x6a, 0x21, pointer],
		...[0x20, remaining, 0x41, 1, 0x6b, 0x21, remaining],
		...[0x0c, 0, 0x0b, 0x0b],
	];
}

function unsigned(value: number): number[] {
	const bytes: number[] = [];
	let rest = value;
	while (rest > 0x7f) {
		bytes.push((rest & 0x7f) | 0x80);
		rest >>>= 7;
	}
	return [...bytes, rest];
}

function signed(value: bigint): number[] {
	const bytes: number[] = [];
	let rest = value;
	while (rest > 63n || rest < -64n) {
		bytes.push(Number(rest & 0x7fn) | 0x80);
		rest >>= 7n;
	}
	return [...bytes, Number(rest & 0x7fn)];
}

class Reader {
	readonly #bytes: Uint8Array;
	offset: number;

	constructor(bytes: Uint8Array, offset = 0) {
		this.#bytes = bytes;
		this.offset = offset;
	}

	byte(): number {
		const value = this.#bytes[this.offset++];
		if (value === undefined)
			throw new Error("componentize.real.unpinned_runtime: truncated module");
		return value;
	}

	skip(length: number): void {
		this.offset += length;
	}

	take(length: number): Uint8Array {
		const start = this.offset;
		this.offset += length;
		return this.#bytes.subarray(start, this.offset);
	}

	unsigned(): number {
		let value = 0;
		let shift = 0;
		for (;;) {
			const byte = this.byte();
			value |= (byte & 0x7f) << shift;
			if (byte < 0x80) return value >>> 0;
			shift += 7;
		}
	}

	name(): string {
		return Buffer.from(this.take(this.unsigned())).toString("utf8");
	}

	limits(): void {
		const flags = this.byte();
		this.#leb();
		if (flags & 1) this.#leb();
	}

	#leb(count = 1): void {
		for (let index = 0; index < count; index++) while (this.byte() >= 0x80);
	}

	#memory(): void {
		const alignment = this.unsigned();
		if (alignment & 0x40) this.#leb();
		this.#leb();
	}

	operands(opcode: number): void {
		if (opcode >= 0x28 && opcode <= 0x3e) this.#memory();
		else if (opcode === 0xfc) this.#bulkOperands(this.unsigned());
		else if (opcode === 0xfd) this.#vectorOperands(this.unsigned());
		else if (opcode === 0x0e) this.#leb(this.unsigned() + 1);
		else if (opcode === 0x1c) this.#leb(this.unsigned());
		else if (opcode === 0x43) this.skip(4);
		else if (opcode === 0x44) this.skip(8);
		else if (opcode === 0x11 || opcode === 0x13) this.#leb(2);
		else if (
			(opcode >= 0x02 && opcode <= 0x04) ||
			(opcode >= 0x20 && opcode <= 0x26) ||
			(opcode >= 0x3f && opcode <= 0x42) ||
			[0x0c, 0x0d, 0xd0].includes(opcode)
		)
			this.#leb();
		else if (
			!(
				(opcode >= 0x45 && opcode <= 0xc4) ||
				[0x00, 0x01, 0x05, 0x0b, 0x0f, 0x1a, 0x1b, 0xd1].includes(opcode)
			)
		)
			throw new Error(
				`componentize.real.unpinned_runtime: opcode ${opcode.toString(16)}`,
			);
	}

	#bulkOperands(opcode: number): void {
		if (opcode <= 7) return;
		if (opcode > 17)
			throw new Error(`componentize.real.unpinned_runtime: bulk ${opcode}`);
		this.#leb([8, 10, 12, 14].includes(opcode) ? 2 : 1);
	}

	#vectorOperands(opcode: number): void {
		if (opcode <= 11 || opcode === 92 || opcode === 93) this.#memory();
		else if (opcode === 12 || opcode === 13) this.skip(16);
		else if (opcode >= 21 && opcode <= 34) this.skip(1);
		else if (opcode >= 84 && opcode <= 91) {
			this.#memory();
			this.skip(1);
		}
	}
}
