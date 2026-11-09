import {
	type CapabilityBinding,
	type CapabilityBindingInput,
	type ConnectivityImplementation,
	parseCapabilityBinding,
	parseSecretRef,
} from "@hobo/bindings";
import { BindingRequestError } from "./errors.js";

/**
 * The closed vocabulary of client operations the local lane can name.
 * `simulateRedelivery` is deliberately absent: it is test-only fault
 * injection on the in-memory queue, not a capability a program may request.
 */
export const QUEUE_OPERATIONS = [
	"complete",
	"dequeue",
	"enqueue",
	"handle",
	"release",
	"signal",
] as const;

export type QueueOperation = (typeof QUEUE_OPERATIONS)[number];

/** Raw request: one alias → binding + chosen connectivity + program/grant ops. */
export interface BindingRequestInput {
	readonly alias: string;
	/** The resolved binding (a parsed `CapabilityBinding` is accepted). */
	readonly binding: CapabilityBindingInput;
	readonly connectivity: ConnectivityImplementation;
	/** Verbs from the resource's `.allow()` (bindle `declaredAllow`). */
	readonly allow: readonly string[];
	/** Operations the program's client asks for. */
	readonly operations: readonly QueueOperation[];
}

/** Output of {@link parseBindingRequest}; the only shape the membrane builds from. */
export interface ParsedBindingRequest {
	readonly parsed: true;
	readonly alias: string;
	readonly binding: CapabilityBinding;
	readonly connectivity: ConnectivityImplementation;
	readonly allow: readonly string[];
	readonly operations: readonly QueueOperation[];
}

const ALIAS = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const RESERVED_ALIASES: ReadonlySet<string> = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);
const OPERATION_SET: ReadonlySet<string> = new Set(QUEUE_OPERATIONS);

function isQueueOperation(value: string): value is QueueOperation {
	return OPERATION_SET.has(value);
}

function stringList(values: readonly string[], field: string): string[] {
	const out = new Set<string>();
	for (const item of values) {
		if (item.length === 0) {
			throw new BindingRequestError(`${field} must hold non-empty strings`);
		}
		out.add(item);
	}
	return [...out].sort();
}

/**
 * Parse-don't-validate boundary for one activation request: slug alias
 * (reserved prototype keys refused), binding parsed by
 * `parseCapabilityBinding`, allow/operations de-duplicated and sorted, and
 * every requested operation a member of {@link QUEUE_OPERATIONS}.
 */
export function parseBindingRequest(
	raw: BindingRequestInput,
): ParsedBindingRequest {
	const { alias } = raw;
	if (!ALIAS.test(alias)) {
		throw new BindingRequestError(
			`binding alias must be a slug matching ${ALIAS.source}`,
		);
	}
	if (RESERVED_ALIASES.has(alias)) {
		throw new BindingRequestError(`binding alias "${alias}" is reserved`);
	}
	let binding: CapabilityBinding;
	try {
		binding = parseCapabilityBinding(raw.binding, parseSecretRef);
	} catch (error) {
		throw new BindingRequestError(
			`alias "${alias}": invalid capability binding`,
			error,
		);
	}
	const operations: QueueOperation[] = [];
	for (const op of stringList(raw.operations, "operations")) {
		if (!isQueueOperation(op)) {
			throw new BindingRequestError(
				`alias "${alias}": "${op}" is not a client operation (${QUEUE_OPERATIONS.join(", ")})`,
			);
		}
		operations.push(op);
	}
	return Object.freeze({
		parsed: true as const,
		alias,
		binding,
		connectivity: raw.connectivity,
		allow: Object.freeze(stringList(raw.allow, "allow")),
		operations: Object.freeze(operations),
	});
}
