import assert from "node:assert/strict";
import {
	create,
	fromBinary,
	fromJsonString,
	type Message,
	toBinary,
	toJsonString,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import {
	RelayCacheOAuthSessionSchema,
	RelayCacheOAuthStateSchema,
	RelayCacheSealedSchema,
} from "../src/_generated/relay_cache_pb.ts";
import {
	type RelayBinary,
	sessionBinary,
	stateBinary,
} from "../src/relay-cache/binary.ts";

let sink = 0;
function race(name: string, a: () => number, b: () => number) {
	const timings: number[][] = [[], []];
	for (let round = 0; round < 10; round++) {
		for (const i of round % 2 ? [1, 0] : [0, 1]) {
			const task = i === 0 ? a : b;
			const start = performance.now();
			for (let n = 0; n < 10000; n++) sink += task();
			if (round >= 2) timings[i]?.push(performance.now() - start);
		}
	}
	const [es = 0, js = 0] = timings.map((times) => {
		times.sort((a, b) => a - b);
		return Math.round(((times[3] ?? 0) + (times[4] ?? 0)) * 50) / 100;
	});
	console.log(name, { es, js, speedup: (es / js).toFixed(2) });
}
function compare<T extends Message>(
	schema: GenMessage<T>,
	value: T,
	js: RelayBinary<T>,
) {
	const es: RelayBinary<T> = {
		encode: (v: T) => toBinary(schema, v),
		decode: (wire: Uint8Array) => fromBinary(schema, wire),
	};
	const bytes = Buffer.from(es.encode(value));
	for (const wire of [
		bytes,
		Buffer.alloc(0),
		Buffer.concat([bytes, Buffer.from([0xf8, 7, 1])]),
	]) {
		assert.deepEqual(js.decode(wire), es.decode(wire));
		assert.deepEqual(
			Buffer.from(js.encode(js.decode(wire))),
			Buffer.from(es.encode(es.decode(wire))),
		);
	}
	for (const [name, metric] of Object.entries({
		encode: (codec: typeof es) => codec.encode(value).length,
		decode: (codec: typeof es) => codec.decode(bytes).$typeName.length,
		roundtrip: (codec: typeof es) =>
			codec.decode(codec.encode(value)).$typeName.length,
		wrapped: (codec: typeof es) => {
			const json = toJsonString(
				RelayCacheSealedSchema,
				create(RelayCacheSealedSchema, {
					keyId: "k".repeat(16),
					nonce: new Uint8Array(12),
					ciphertext: codec.encode(value),
				}),
			);
			return codec.decode(
				Buffer.from(fromJsonString(RelayCacheSealedSchema, json).ciphertext),
			).$typeName.length;
		},
	}))
		race(
			schema.name + " " + name,
			() => metric(es),
			() => metric(js),
		);
}
const common = {
	accountId: "account-1",
	controlToken: "a".repeat(128),
	expiresAtMs: 1800000000000,
};
compare(
	RelayCacheOAuthStateSchema,
	create(RelayCacheOAuthStateSchema, {
		...common,
		browserDigest: "b".repeat(64),
		verifier: "x".repeat(43),
	}),
	stateBinary,
);
compare(
	RelayCacheOAuthSessionSchema,
	create(RelayCacheOAuthSessionSchema, {
		...common,
		githubId: 12345,
		githubToken: "z".repeat(40),
	}),
	sessionBinary,
);
assert.ok(sink);
