/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening -- The data boundary snapshots and validates structural requests. */
import { types } from "node:util";
import {
	CANONICAL_TYPES,
	type DatasetSchema,
	decodeRecordKey,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	schemaToJson,
} from "./canonical.js";
import { DataCoreError } from "./errors.js";
import { canonicalEncode, type JsonValue, parseJsonText } from "./json.js";
import {
	ENGINE_DECLARATION_CONTRACT,
	type EngineBinding,
	type ReadRequest,
	type WriteRequest,
} from "./spi.js";

export const ATOMIC_DOCUMENT_MAX_RECORD_BYTES = 256 * 1024;
export const ATOMIC_DOCUMENT_MAX_BATCH = 100;
export const ATOMIC_DOCUMENT_MAX_KEY_BYTES = 2048;
export const ATOMIC_DOCUMENT_MAX_BATCH_BYTES = 3 * 1024 * 1024;
const MAX_DOCUMENT_DEPTH = 32;
const MAX_DOCUMENT_NODES = 65536;

export type AtomicDocumentChange =
	| Readonly<{ key: string; value: string }>
	| Readonly<{ key: string; value: undefined }>;

/**
 * A provider must implement linearizable reads and insert-if-absent, and apply
 * a batch atomically in order. It must not share this keyspace with another
 * owner. A thrown mutation may have committed; callers must reconcile it.
 */
export interface AtomicDocumentExecutor {
	get(key: string): Promise<string | undefined>;
	insertIfAbsent(key: string, value: string): Promise<boolean>;
	transact(changes: readonly AtomicDocumentChange[]): Promise<void>;
}

export class AtomicDocumentOutcomeUnknown extends Error {
	constructor(cause: unknown) {
		super("Document mutation outcome is unknown; reconcile before retrying", {
			cause,
		});
		this.name = "AtomicDocumentOutcomeUnknown";
	}
}

function invalid(message: string): never {
	throw new DataCoreError("INVALID_RECORD", message);
}
function dataField(value: object, name: string, optional = false): unknown {
	const field = Object.getOwnPropertyDescriptor(value, name);
	if (field === undefined && optional) return undefined;
	if (!field || !Object.hasOwn(field, "value") || !field.enumerable)
		return invalid("document request must contain own data fields");
	return field.value;
}
function dataRecord(value: unknown): object {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return invalid("document request must be an own data object");
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		return invalid("document request must be an own data object");
	return value;
}
function snapshotJson(
	value: unknown,
	budget: { nodes: number; bytes: number },
	depth = 0,
	ancestors = new WeakSet<object>(),
): JsonValue {
	budget.nodes++;
	if (budget.nodes > MAX_DOCUMENT_NODES || depth > MAX_DOCUMENT_DEPTH)
		return invalid("document structure exceeds the supported limit");
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		budget.bytes += Buffer.byteLength(value, "utf8");
		if (budget.bytes > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
			return invalid("document batch exceeds the supported limit");
		return value;
	}
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		ancestors.has(value)
	)
		return invalid("document contains a non-JSON value or cycle");
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			if (
				Object.getPrototypeOf(value) !== Array.prototype ||
				value.length > MAX_DOCUMENT_NODES ||
				Reflect.ownKeys(value).length !== value.length + 1
			)
				return invalid("document arrays must be bounded and dense");
			const result: JsonValue[] = [];
			for (let i = 0; i < value.length; i++)
				Object.defineProperty(result, String(i), {
					value: snapshotJson(
						dataField(value, String(i)),
						budget,
						depth + 1,
						ancestors,
					),
					enumerable: true,
					configurable: true,
					writable: true,
				});
			return result;
		}
		const source = dataRecord(value);
		const keys = Reflect.ownKeys(source);
		if (keys.length > MAX_DOCUMENT_NODES)
			return invalid("document object exceeds the supported limit");
		const result: Record<string, JsonValue> = Object.create(null);
		for (const name of keys) {
			if (typeof name !== "string")
				return invalid("document keys must be strings");
			budget.bytes += Buffer.byteLength(name, "utf8");
			if (budget.bytes > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
				return invalid("document batch exceeds the supported limit");
			result[name] = snapshotJson(
				dataField(source, name),
				budget,
				depth + 1,
				ancestors,
			);
		}
		return result;
	} finally {
		ancestors.delete(value);
	}
}
function key(parts: readonly string[]): string {
	const result = `hobo:${Buffer.from(JSON.stringify(parts), "utf8").toString("base64url")}`;
	if (Buffer.byteLength(result, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES)
		return invalid("document key exceeds the supported limit");
	return result;
}
const schemaKey = (dataset: string) => key(["schema", dataset]);
const recordKey = (dataset: string, tenant: string, record: string) =>
	key(["record", dataset, tenant, record]);
function canonicalKey(schema: DatasetSchema, value: string): string {
	return encodeRecordKey(schema, decodeRecordKey(schema, value));
}
function declaration() {
	return Object.freeze({
		contract: ENGINE_DECLARATION_CONTRACT,
		engine: "atomic-document",
		profile: "data.document/v1",
		paradigm: "document" as const,
		ports: ["datasets", "records"] as const,
		captureOrdering: "none" as const,
		fenceEnforcement: "none" as const,
		snapshotConsistency: "none" as const,
		ddlTransactional: false,
		nativeProfiles: [],
		typeMapping: {
			engine: "atomic-document",
			edges: CANONICAL_TYPES.map((type) => ({
				canonical: type,
				native: "canonical-json",
				write: "exact" as const,
				read: "exact" as const,
				note: "",
			})),
		},
		impedance: [],
		maxRecordBytes: ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
	});
}

/** Adapts an atomic document keyspace to HoBo's canonical data-engine SPI. */
export function createAtomicDocumentEngine(
	executor: AtomicDocumentExecutor,
): EngineBinding {
	const load = async (dataset: string): Promise<DatasetSchema | undefined> => {
		if (typeof dataset !== "string" || Buffer.byteLength(dataset, "utf8") > 63)
			return invalid("dataset identity is invalid");
		const raw = await executor.get(schemaKey(dataset));
		if (raw === undefined) return undefined;
		if (Buffer.byteLength(raw, "utf8") > ATOMIC_DOCUMENT_MAX_RECORD_BYTES)
			return invalid("stored dataset schema exceeds the supported limit");
		const schema = parseDatasetSchema(parseJsonText(raw));
		if (
			schema.name !== dataset ||
			canonicalEncode(schemaToJson(schema)) !== raw
		)
			return invalid("stored dataset schema is inconsistent");
		return schema;
	};
	const requireSchema = async (dataset: string): Promise<DatasetSchema> => {
		const schema = await load(dataset);
		if (!schema)
			throw new DataCoreError(
				"INVALID_DATASET_SCHEMA",
				`dataset ${dataset} does not exist`,
			);
		return schema;
	};
	return Object.freeze({
		declaration: declaration(),
		datasets: Object.freeze({
			async ensureDataset(input: DatasetSchema) {
				const schema = parseDatasetSchema(
					snapshotJson(input, { nodes: 0, bytes: 0 }),
				);
				const raw = canonicalEncode(schemaToJson(schema));
				if (Buffer.byteLength(raw, "utf8") > ATOMIC_DOCUMENT_MAX_RECORD_BYTES)
					throw new DataCoreError(
						"INVALID_DATASET_SCHEMA",
						"dataset schema exceeds the supported limit",
					);
				let created: boolean;
				try {
					created = await executor.insertIfAbsent(schemaKey(schema.name), raw);
				} catch (cause) {
					throw new AtomicDocumentOutcomeUnknown(cause);
				}
				if (created) return { dataset: schema.name, created: true };
				const existing = await load(schema.name);
				if (!existing || canonicalEncode(schemaToJson(existing)) !== raw)
					throw new DataCoreError(
						"INVALID_DATASET_SCHEMA",
						`dataset ${schema.name} has a different schema`,
					);
				return { dataset: schema.name, created: false };
			},
			describeDataset: load,
		}),
		records: Object.freeze({
			async write(request: WriteRequest) {
				const input = dataRecord(request);
				const dataset = dataField(input, "dataset");
				const mutations = dataField(input, "mutations");
				if (
					typeof dataset !== "string" ||
					Buffer.byteLength(dataset, "utf8") > 63 ||
					!Array.isArray(mutations) ||
					types.isProxy(mutations) ||
					Object.getPrototypeOf(mutations) !== Array.prototype ||
					mutations.length > ATOMIC_DOCUMENT_MAX_BATCH ||
					Reflect.ownKeys(mutations).length !== mutations.length + 1
				)
					return invalid(
						"document batch is invalid or exceeds the supported limit",
					);
				const budget = { nodes: 0, bytes: 0 };
				const captured: {
					tenant: string;
					key: string;
					op: string;
					record?: JsonValue;
				}[] = [];
				for (let i = 0; i < mutations.length; i++) {
					const mutation = dataRecord(dataField(mutations, String(i)));
					const tenant = dataField(mutation, "tenant");
					const keyValue = dataField(mutation, "key");
					const op = dataField(mutation, "op");
					const record = dataField(mutation, "record", true);
					if (
						typeof tenant !== "string" ||
						typeof keyValue !== "string" ||
						typeof op !== "string" ||
						Buffer.byteLength(tenant, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES ||
						Buffer.byteLength(keyValue, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES
					)
						return invalid("document identity is invalid");
					const copy: {
						tenant: string;
						key: string;
						op: string;
						record?: JsonValue;
					} = { tenant, key: keyValue, op };
					if (record !== undefined) copy.record = snapshotJson(record, budget);
					Object.defineProperty(captured, String(i), {
						value: copy,
						enumerable: true,
						configurable: true,
						writable: true,
					});
				}
				const schema = await requireSchema(dataset);
				const changes = new Map<string, AtomicDocumentChange>();
				let bytes = 0;
				for (const mutation of captured) {
					const normalizedKey = canonicalKey(schema, mutation.key);
					if (normalizedKey !== mutation.key)
						return invalid("document key is not canonical");
					const storageKey = recordKey(
						schema.name,
						mutation.tenant,
						normalizedKey,
					);
					if (mutation.op === "delete") {
						if (mutation.record !== undefined)
							return invalid("delete must not contain a record");
						changes.set(
							storageKey,
							Object.freeze({ key: storageKey, value: undefined }),
						);
					} else if (mutation.op === "upsert") {
						const record = parseCanonicalRecord(schema, mutation.record);
						if (encodeRecordKey(schema, record) !== normalizedKey)
							return invalid("record key does not match the mutation");
						const value = canonicalEncode(record);
						if (
							Buffer.byteLength(value, "utf8") >
							ATOMIC_DOCUMENT_MAX_RECORD_BYTES
						)
							return invalid("document exceeds the supported limit");
						bytes += Buffer.byteLength(value, "utf8");
						if (bytes > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
							return invalid("document batch exceeds the supported limit");
						changes.set(storageKey, Object.freeze({ key: storageKey, value }));
					} else return invalid("document mutation is invalid");
				}
				if (changes.size > 0) {
					try {
						await executor.transact(Object.freeze([...changes.values()]));
					} catch (cause) {
						throw new AtomicDocumentOutcomeUnknown(cause);
					}
				}
				return { applied: captured.length };
			},
			async read(request: ReadRequest) {
				const input = dataRecord(request);
				const dataset = dataField(input, "dataset");
				const tenant = dataField(input, "tenant");
				const requestedKey = dataField(input, "key");
				if (
					typeof dataset !== "string" ||
					typeof tenant !== "string" ||
					typeof requestedKey !== "string" ||
					Buffer.byteLength(dataset, "utf8") > 63 ||
					Buffer.byteLength(tenant, "utf8") > ATOMIC_DOCUMENT_MAX_KEY_BYTES ||
					Buffer.byteLength(requestedKey, "utf8") >
						ATOMIC_DOCUMENT_MAX_KEY_BYTES
				)
					return invalid("document identity is invalid");
				const schema = await requireSchema(dataset);
				const normalizedKey = canonicalKey(schema, requestedKey);
				if (normalizedKey !== requestedKey)
					return invalid("document key is not canonical");
				const raw = await executor.get(
					recordKey(schema.name, tenant, normalizedKey),
				);
				if (raw === undefined) return undefined;
				if (Buffer.byteLength(raw, "utf8") > ATOMIC_DOCUMENT_MAX_RECORD_BYTES)
					return invalid("stored document exceeds the supported limit");
				const record = parseCanonicalRecord(schema, parseJsonText(raw));
				if (
					canonicalEncode(record) !== raw ||
					encodeRecordKey(schema, record) !== normalizedKey
				)
					return invalid("stored document is inconsistent");
				return record;
			},
		}),
		close() {},
	});
}
