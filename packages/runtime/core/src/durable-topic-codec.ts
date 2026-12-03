/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import { types } from "node:util";
import {
	type DurableMessagingLimits,
	type DurableMessagingOperation,
	parseDurableMessagingOperation,
} from "@hobo/core";

function invalid(): never {
	throw new TypeError("durable_topic.invalid_value");
}
export function record(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return invalid();
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return invalid();
	const keys = Reflect.ownKeys(value);
	if (
		keys.length > required.length + optional.length ||
		keys.some(
			(key) =>
				typeof key !== "string" ||
				(!required.includes(key) && !optional.includes(key)),
		)
	)
		return invalid();
	const result: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		if (typeof key !== "string") return invalid();
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (
			descriptor === undefined ||
			!Object.hasOwn(descriptor, "value") ||
			!descriptor.enumerable
		)
			return invalid();
		result[key] = descriptor.value;
	}
	if (required.some((key) => !Object.hasOwn(result, key))) return invalid();
	return result;
}
export function array(value: unknown, max: number): unknown[] {
	if (types.isProxy(value) || !Array.isArray(value)) return invalid();
	const len = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (
		!Number.isSafeInteger(len) ||
		len < 0 ||
		len > max ||
		Reflect.ownKeys(value).length !== len + 1
	)
		return invalid();
	const out: unknown[] = [];
	for (let i = 0; i < len; i++) {
		const property = Object.getOwnPropertyDescriptor(value, String(i));
		if (
			property === undefined ||
			!Object.hasOwn(property, "value") ||
			!property.enumerable
		)
			return invalid();
		out.push(property.value);
	}
	return out;
}
export function text(
	value: unknown,
	max: number,
	empty = false,
	controls = false,
): string {
	if (
		typeof value !== "string" ||
		(!empty && value.length === 0) ||
		value.length > max ||
		/[\p{Cs}]/u.test(value) ||
		(!controls && /[\p{Cc}]/u.test(value)) ||
		Buffer.byteLength(value, "utf8") > max
	)
		return invalid();
	return value;
}
export function integer(
	value: unknown,
	max = Number.MAX_SAFE_INTEGER,
	min = 0,
): number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < min ||
		value > max
	)
		return invalid();
	return value;
}
export function bytes(value: unknown, max: number): Uint8Array {
	if (types.isProxy(value) || !types.isUint8Array(value)) return invalid();
	const proto = Object.getPrototypeOf(Uint8Array.prototype);
	const size = Object.getOwnPropertyDescriptor(proto, "byteLength")?.get;
	const buffer = Object.getOwnPropertyDescriptor(proto, "buffer")?.get;
	if (size === undefined || buffer === undefined) return invalid();
	const n = size.call(value);
	const parent = buffer.call(value);
	if (
		!Number.isSafeInteger(n) ||
		n < 0 ||
		n > max ||
		types.isSharedArrayBuffer(parent) ||
		Reflect.ownKeys(value).length !== n
	)
		return invalid();
	const p = Object.getPrototypeOf(value);
	if (p !== Uint8Array.prototype && p !== Buffer.prototype) return invalid();
	const copy = new Uint8Array(n);
	Uint8Array.prototype.set.call(copy, value);
	return copy;
}
export function operation(input: unknown): DurableMessagingOperation {
	const fields = record(input, ["id", "expiresAtMs"]);
	return parseDurableMessagingOperation({
		id: fields.id,
		expiresAtMs: fields.expiresAtMs,
	});
}
export function requestOperation(value: unknown): DurableMessagingOperation {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return invalid();
	const field = Object.getOwnPropertyDescriptor(value, "operation");
	if (
		field === undefined ||
		!Object.hasOwn(field, "value") ||
		!field.enumerable
	)
		return invalid();
	return operation(field.value);
}

export function message(value: unknown, cap: DurableMessagingLimits) {
	const d = record(value, ["id", "subject", "payload", "attributes"]);
	let total = 0;
	const seen = new Set<string>();
	const attributes = array(d.attributes, cap.attributeCount).map((entry) => {
		const item = record(entry, ["key", "value"]);
		const key = text(item.key, cap.attributeBytes, false, true);
		const val = text(item.value, cap.attributeBytes, true, true);
		total += Buffer.byteLength(key) + Buffer.byteLength(val);
		if (seen.has(key) || total > cap.attributeBytes) return invalid();
		seen.add(key);
		return { key, value: val };
	});
	return {
		id: text(d.id, cap.nameBytes),
		subject: text(d.subject, cap.nameBytes),
		payload: Buffer.from(bytes(d.payload, cap.payloadBytes)).toString("base64"),
		attributes,
	};
}

export function permanentlyMalformedOperation(value: unknown): boolean {
	try {
		if (
			typeof value !== "object" ||
			value === null ||
			types.isProxy(value) ||
			Array.isArray(value)
		)
			return false;
		const field = Object.getOwnPropertyDescriptor(value, "operation");
		if (
			field === undefined ||
			!Object.hasOwn(field, "value") ||
			!field.enumerable
		)
			return false;
		const envelope = record(field.value, ["id", "expiresAtMs"]);
		if (
			typeof envelope.id !== "string" ||
			typeof envelope.expiresAtMs !== "number"
		)
			return false;
		try {
			parseDurableMessagingOperation({
				id: envelope.id,
				expiresAtMs: envelope.expiresAtMs,
			});
			return false;
		} catch {
			return true;
		}
	} catch {
		return false;
	}
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
