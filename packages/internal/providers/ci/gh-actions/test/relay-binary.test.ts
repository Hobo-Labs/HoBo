import { create, fromBinary, type Message, toBinary } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { expect, test } from "vitest";
import {
	RelayCacheOAuthSessionSchema,
	RelayCacheOAuthStateSchema,
} from "../src/_generated/relay_cache_pb.js";
import {
	type RelayBinary,
	sessionBinary,
	stateBinary,
} from "../src/relay-cache/binary.js";

function interoperability<T extends Message>(
	schema: GenMessage<T>,
	codec: RelayBinary<T>,
	input: T,
) {
	for (const value of [create(schema), input]) {
		const bytes = toBinary(schema, value);
		expect(Uint8Array.from(codec.encode(value))).toEqual(bytes);
		expect(fromBinary(schema, codec.encode(value))).toEqual(value);
		for (const wire of [bytes, Buffer.from(bytes)]) {
			expect(codec.decode(wire)).toStrictEqual(value);
		}
	}
	const extended = Uint8Array.from([
		...toBinary(schema, input),
		0xf8,
		7,
		1,
		0x82,
		8,
		2,
		65,
		66,
	]);
	const decoded = codec.decode(extended);
	expect(decoded).toStrictEqual(fromBinary(schema, extended));
	expect(Uint8Array.from(codec.encode(decoded))).toEqual(extended);
	expect(() => codec.decode(Uint8Array.of(10, 5, 1))).toThrow();
}
test("state records stay compatible with generated Protobuf-ES messages", () => {
	interoperability(
		RelayCacheOAuthStateSchema,
		stateBinary,
		create(RelayCacheOAuthStateSchema, {
			accountId: "test",
			browserDigest: "a".repeat(64),
			controlToken: "fixture",
			verifier: "✓",
			expiresAtMs: 1800000000000,
		}),
	);
});
test("session records preserve doubles and absent defaults", () => {
	interoperability(
		RelayCacheOAuthSessionSchema,
		sessionBinary,
		create(RelayCacheOAuthSessionSchema, {
			accountId: "test",
			githubId: Number.MAX_SAFE_INTEGER,
			githubToken: "fixture",
			expiresAtMs: 1800000000000,
		}),
	);
});
