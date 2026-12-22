import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	create,
	type DescMessage,
	fromBinary,
	type Message,
	ScalarType,
	toBinary,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
	read,
	write,
} from "../../packages/internal/core/kernel/src/protobuf-codec.ts";

const schemas = new Map<string, GenMessage<Message>>();
for (const path of [
	"fleet/core/src/_generated/fleet",
	"fleet/agent/src/_generated/worker_release",
	"economics/broker/src/_generated/yard_placement",
	"economics/broker/src/_generated/shared_capacity",
	"core/management/src/_generated/operations",
	"economics/backend-routing/src/_generated/approved_move",
	"runtime/core/src/_generated/agent_task",
	"runtime/core/src/_generated/replay/replay_report",
]) {
	const bindings: Record<string, GenMessage<Message>> = await import(
		new URL(`../../packages/internal/${path}_pb.ts`, import.meta.url).href
	);
	for (const [key, schema] of Object.entries(bindings))
		if (key.endsWith("Schema") && schema.kind === "message")
			schemas.set(schema.typeName, schema);
}
function example(schema: DescMessage, depth = 0, index = 1): Message {
	const message = create(schema);
	if (depth > 6) return message;
	for (const field of schema.fields) {
		const name = field.localName;
		function value(i: number) {
			if (field.message) return example(field.message, depth + 1, i);
			if (field.enum) return field.enum.values[1]?.number ?? 0;
			switch (field.scalar) {
				case ScalarType.STRING:
					if (/at$|after$|before$/iu.test(name)) return "2026-10-18T08:22:33Z";
					return /digest|hash|thumbprint/iu.test(name)
						? "a".repeat(64)
						: `${name}-sample-${i}`;
				case ScalarType.BYTES:
					return Uint8Array.from(
						{ length: /payload|chunk|data/iu.test(name) ? 512 : 64 },
						(_, j) => j % 255,
					);
				case ScalarType.BOOL:
					return true;
				case ScalarType.UINT64:
					return 9007199254740993n;
				default:
					return i;
			}
		}
		if (field.oneof) throw new Error(`Add a fixture for ${field.name}`);
		const input =
			field.fieldKind === "list"
				? Array.from(
						{ length: /members|entries|checkpoints/u.test(name) ? 12 : 2 },
						(_, i) => value(i + 1),
					)
				: field.fieldKind === "map"
					? { one: value(1), two: value(2) }
					: value(index);
		Reflect.set(message, name, input);
	}
	return message;
}
function measure(fn: () => number, n: number) {
	let sink = 0;
	const start = performance.now(),
		cpu = process.cpuUsage();
	for (let i = 0; i < n; i++) sink += fn();
	const delta = process.cpuUsage(cpu);
	if (!sink) throw new Error("Empty result");
	return {
		cpu: (delta.user + delta.system) / n,
		wall: ((performance.now() - start) * 1000) / n,
	};
}
type Timing = ReturnType<typeof measure>;
function median(values: Timing[], field: keyof Timing) {
	const sorted = values.map((x) => x[field]).sort((a, b) => a - b);
	const result = sorted.at(Math.floor(values.length / 2));
	assert.ok(result);
	return result.toFixed(3);
}
const rows = readFileSync(
	new URL("../checks/schema-codecs.tsv", import.meta.url),
	"utf8",
)
	.trim()
	.split("\n")
	.slice(1);
const targets = new Set(rows.map((row) => row.split("\t")[0]));
const reverse = process.argv.includes("--reverse");
for (const row of rows) {
	const [name, direction] = row.split("\t");
	assert.ok(name);
	const schema = schemas.get(name);
	assert.ok(schema, name);
	const record = example(schema),
		wire = toBinary(schema, record);
	for (const m of [
		record,
		create(schema),
		fromBinary(schema, Uint8Array.from([...wire, 248, 7, 1])),
	]) {
		const bytes: Uint8Array = toBinary(schema, m);
		assert.deepStrictEqual(write(schema, m), bytes);
		assert.deepStrictEqual(read(schema, bytes), m);
	}
	const es =
		direction === "read"
			? () => fromBinary(schema, wire).$typeName.length
			: () => toBinary(schema, record).length;
	const js =
		direction === "read"
			? () =>
					targets.has(schema.typeName) ? read(schema, wire).$typeName.length : 0
			: () => (targets.has(schema.typeName) ? write(schema, record).length : 0);
	const count = Math.max(80, Math.min(3000, Math.floor(2000000 / wire.length)));
	const reference: Timing[] = [],
		candidate: Timing[] = [];
	for (let i = -2; i < 13; i++) {
		const first = (i % 2 === 0) !== reverse;
		const a = measure(first ? es : js, count),
			b = measure(first ? js : es, count);
		if (i >= 0) {
			reference.push(first ? a : b);
			candidate.push(first ? b : a);
		}
	}
	console.log(
		[
			name,
			direction,
			median(reference, "cpu"),
			median(candidate, "cpu"),
			median(reference, "wall"),
			median(candidate, "wall"),
		].join("\t"),
	);
}
