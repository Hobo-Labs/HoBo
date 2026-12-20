import {
	create,
	type DescMessage,
	type Message,
	ScalarType,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import { FeatureSet_FieldPresence } from "@bufbuild/protobuf/wkt";
import pb from "protobufjs/light.js";

type FieldValue =
	| number
	| bigint
	| Message
	| Message[]
	| pb.Message
	| pb.Message[]
	| pb.Long
	| number[]
	| Record<string, string>
	| string;
type Transform = (value: Message, unknownFields: boolean) => Message;
type Mapping = {
	key: string;
	convert(value: FieldValue, unknownFields: boolean): FieldValue;
};
type Binding = {
	id: string;
	prepare: Transform;
	restore: (value: pb.Message) => Message;
};
const cache = new WeakMap<DescMessage, ReturnType<typeof compile>>();

function checkedInteger(value: number, min: number) {
	if (!Number.isInteger(value) || value < min || value > min + 4294967295)
		throw new RangeError("Invalid protobuf integer");
	return value;
}
function unsignedLong(value: bigint) {
	if (value < 0n || value > 18446744073709551615n)
		throw new RangeError("Invalid protobuf uint64");
	return value === 0n ? 0 : String(value);
}
function prepareList(prepare: Transform) {
	return (values: Message[], unknownFields: boolean) => {
		let copy: Message[] | undefined;
		for (const [i, value] of values.entries()) {
			const prepared = prepare(value, unknownFields);
			if (prepared !== value) {
				copy ??= values.slice();
				copy[i] = prepared;
			}
		}
		return copy ?? values;
	};
}
function binding(
	schema: DescMessage,
	id: string,
	encode: Mapping[],
	decode: Mapping[],
): Binding {
	return {
		id,
		prepare(message, unknownFields) {
			if (message.$typeName !== schema.typeName)
				throw new TypeError(schema.typeName);
			let copy: (Message & { $unknowns?: Uint8Array[] }) | undefined;
			for (const { key, convert } of encode) {
				const value = Object.getOwnPropertyDescriptor(message, key)?.value;
				if (value === undefined) continue;
				const next = convert(value, unknownFields);
				if (value !== next) {
					copy ??= { ...message };
					Reflect.set(copy, key, next);
				}
			}
			if (unknownFields && message.$unknown?.length) {
				copy ??= { ...message };
				copy.$unknowns = message.$unknown.map((f) =>
					pb.Writer.create()
						.uint32(((f.no << 3) | f.wireType) >>> 0)
						.raw(f.data)
						.finish(),
				);
			}
			return copy ?? message;
		},
		restore(message) {
			const result = Object.assign(create(schema), message);
			for (const { key, convert } of decode)
				if (Object.hasOwn(message, key))
					Reflect.set(
						result,
						key,
						convert(Object.getOwnPropertyDescriptor(message, key)?.value, true),
					);
			if (message.$unknowns)
				result.$unknown = message.$unknowns.map((raw) => {
					const r = pb.Reader.create(raw),
						tag = r.uint32();
					if (schema.fields.some((f) => f.number === tag >>> 3))
						throw new TypeError("Invalid protobuf wire type");
					return {
						no: tag >>> 3,
						wireType: tag & 7,
						data: raw.subarray(r.pos),
					};
				});
			return result;
		},
	};
}

function compile(root: DescMessage) {
	const definitions: Record<string, pb.IType> = {},
		mapped = new Map<DescMessage, Binding>();
	function visit(schema: DescMessage): Binding {
		const cached = mapped.get(schema);
		if (cached) return cached;
		const encode: Mapping[] = [],
			decode: Mapping[] = [];
		const entry = binding(schema, `T${mapped.size}`, encode, decode);
		mapped.set(schema, entry);
		const fields: Record<string, pb.IField> = {},
			oneofs: Record<string, pb.IOneOf> = {};
		definitions[entry.id] = { edition: "proto3", fields, oneofs };
		for (const f of schema.fields) {
			const key = f.localName;
			if (
				f.oneof ||
				(f.fieldKind === "map" &&
					(f.mapKey !== ScalarType.STRING || f.scalar !== ScalarType.STRING))
			)
				throw new TypeError(f.name);
			const nested = f.message && visit(f.message);
			const type =
				nested?.id ??
				(f.enum ? "int32" : ScalarType[f.scalar ?? 0]?.toLowerCase());
			if (
				!type ||
				(!nested &&
					![
						"string",
						"uint32",
						"uint64",
						"bytes",
						"bool",
						"int32",
						"double",
					].includes(type))
			)
				throw new TypeError(f.name);
			const list = f.fieldKind === "list";
			const field: pb.IField & { keyType?: string } = { id: f.number, type };
			if (list) field.rule = "repeated";
			if (f.fieldKind === "map") field.keyType = "string";
			fields[key] = field;
			if (
				f.presence === FeatureSet_FieldPresence.EXPLICIT &&
				!nested &&
				!list &&
				f.fieldKind !== "map"
			)
				oneofs[`_${key}`] = { oneof: [key] };
			if (nested) {
				encode.push({
					key,
					convert: list ? prepareList(nested.prepare) : nested.prepare,
				});
				decode.push({
					key,
					convert: list
						? (values: pb.Message[]) => values.map(nested.restore)
						: nested.restore,
				});
			} else if (type === "uint64") {
				if (list) throw new TypeError(key);
				encode.push({ key, convert: unsignedLong });
				decode.push({
					key,
					convert: (value: pb.Long) => BigInt(value.toString()),
				});
			} else if (type === "uint32" || type === "int32") {
				const min = type === "uint32" ? 0 : -2147483648;
				encode.push({
					key,
					convert: list
						? (values: number[]) => {
								for (const x of values) checkedInteger(x, min);
								return values;
							}
						: (value: number) => checkedInteger(value, min),
				});
			} else if (f.fieldKind === "map")
				decode.push({
					key,
					convert: (value: Record<string, string>) => ({ ...value }),
				});
		}
		return entry;
	}
	const entry = visit(root);
	const type = pb.Root.fromJSON({ nested: definitions })
		.resolveAll()
		.lookupType(entry.id)
		.setup();
	return { type, ...entry };
}
function codec(schema: DescMessage) {
	let binding = cache.get(schema);
	if (!binding) {
		binding = compile(schema);
		cache.set(schema, binding);
	}
	return binding;
}
export function write<T extends Message>(
	schema: GenMessage<T>,
	message: T,
	options?: { writeUnknownFields?: boolean },
) {
	const binding = codec(schema);
	const bytes = binding.type
		.encode(binding.prepare(message, options?.writeUnknownFields !== false))
		.finish();
	return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
}
export function read<T extends Message>(
	schema: GenMessage<T>,
	bytes: Uint8Array,
): T;
export function read(schema: DescMessage, bytes: Uint8Array): Message {
	const binding = codec(schema);
	const reader = pb.Reader.create(bytes);
	reader.discardUnknown = false;
	return binding.restore(binding.type.decode(reader));
}
