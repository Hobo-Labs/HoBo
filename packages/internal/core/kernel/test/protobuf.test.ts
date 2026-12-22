import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { UInt64ValueSchema, ValueSchema } from "@bufbuild/protobuf/wkt";
import { expect, it } from "vitest";
import { MessagingSpecSchema } from "../src/_generated/messaging_port_pb.js";
import { read, write } from "../src/protobuf-codec.js";

it("preserves nested mappings and unknown fields without mutating the input", () => {
	const value = create(MessagingSpecSchema, {
		topics: [{ name: "⚡", labels: { tier: "prod" } }],
		subscriptions: [{ maxDeliveryAttempts: 4294967295 }],
	});
	const unknown = [{ no: 111, wireType: 0, data: Uint8Array.of(127) }];
	value.$unknown = unknown;
	for (const topic of value.topics) topic.$unknown = unknown;
	for (const writeUnknownFields of [false, true]) {
		const options = { writeUnknownFields };
		const bytes = toBinary(MessagingSpecSchema, value, options);
		expect(write(MessagingSpecSchema, value, options)).toStrictEqual(bytes);
		expect(read(MessagingSpecSchema, bytes)).toStrictEqual(
			fromBinary(MessagingSpecSchema, bytes),
		);
	}
	expect(value.topics[0]?.$unknown).toBe(unknown);
});
it("retains all 64 bits and rejects overflow", () => {
	for (const value of [0n, 9007199254740993n, 18446744073709551615n]) {
		const m = create(UInt64ValueSchema, { value });
		const bytes = write(UInt64ValueSchema, m);
		expect(bytes).toStrictEqual(toBinary(UInt64ValueSchema, m));
		expect(read(UInt64ValueSchema, bytes)).toStrictEqual(m);
	}
	expect(() =>
		write(UInt64ValueSchema, create(UInt64ValueSchema, { value: -1n })),
	).toThrow(RangeError);
	expect(() =>
		write(
			MessagingSpecSchema,
			create(MessagingSpecSchema, {
				subscriptions: [{ maxDeliveryAttempts: -1 }],
			}),
		),
	).toThrow(RangeError);
});
it("rejects unsupported oneofs, invalid wire types and truncated fields", () => {
	expect(() => read(ValueSchema, new Uint8Array())).toThrow();
	for (const bytes of [Uint8Array.of(8, 0), Uint8Array.of(10, 2, 65)])
		expect(() => read(MessagingSpecSchema, bytes)).toThrow();
});
