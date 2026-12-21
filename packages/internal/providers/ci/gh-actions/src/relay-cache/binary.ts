import { create, type Message, ScalarType } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { FeatureSet_FieldPresence } from "@bufbuild/protobuf/wkt";
import pb from "protobufjs/light.js";
import {
	RelayCacheOAuthSessionSchema,
	RelayCacheOAuthStateSchema,
} from "../_generated/relay_cache_pb.js";

function relayBinary<T extends Message>(schema: GenMessage<T>) {
	const fields: Record<string, { type: string; id: number }> = {};
	for (const field of schema.fields) {
		if (
			field.fieldKind !== "scalar" ||
			field.presence !== FeatureSet_FieldPresence.IMPLICIT ||
			(field.scalar !== ScalarType.STRING && field.scalar !== ScalarType.DOUBLE)
		)
			throw new Error(`Unsupported relay field ${field.name}`);
		fields[field.localName] = {
			type: field.scalar === ScalarType.STRING ? "string" : "double",
			id: field.number,
		};
	}
	const type = pb.Type.fromJSON(schema.name, {
		edition: "proto3",
		fields,
	}).setup();
	return {
		encode(value: T) {
			if (!value.$unknown?.length) return type.encode(value).finish();
			const $unknowns = value.$unknown.map((f) =>
				Buffer.concat([
					pb.Writer.create()
						.uint32((f.no << 3) | f.wireType)
						.finish(),
					f.data,
				]),
			);
			return type.encode({ ...value, $unknowns }).finish();
		},
		decode(bytes: Uint8Array): T {
			const reader = pb.Reader.create(bytes);
			reader.discardUnknown = false;
			const decoded = type.decode(reader);
			const value = Object.assign(create(schema), decoded);
			if (decoded.$unknowns)
				value.$unknown = decoded.$unknowns.map((raw) => {
					const field = pb.Reader.create(raw);
					const tag = field.uint32();
					return {
						no: tag >>> 3,
						wireType: tag & 7,
						data: raw.subarray(field.pos),
					};
				});
			return value;
		},
	};
}

export const stateBinary = relayBinary(RelayCacheOAuthStateSchema);
export const sessionBinary = relayBinary(RelayCacheOAuthSessionSchema);
export type RelayBinary<T extends Message> = {
	encode(value: T): Uint8Array;
	decode(bytes: Uint8Array): T;
};
