export {
	DEFAULT_METADATA_CODEC,
	DEFAULT_PAYLOAD_CODEC,
	DEFAULT_STATE_CODEC,
	decodeJson,
	decodeMetadata,
	decodePayload,
	encodeJson,
	encodeMetadata,
	encodePayload,
	type PayloadCodec,
	parseCodec,
	UnsupportedCodecError,
} from "./codec.js";
export {
	asBigInt,
	asBytes,
	asNumber,
	asText,
	type SqliteDriver,
	type SqliteRunResult,
	type SqliteStatement,
	type SqliteValue,
} from "./driver.js";
export { createDeterministicId, createUlidGenerator } from "./ids.js";
export {
	type JournalOpenOptions,
	type ParsedEventInput,
	SqliteJournal,
	type StreamHead,
} from "./journal.js";
export { assertIntegrity } from "./integrity.js";
export { JournalFormatError } from "./open.js";
export {
	createMemoryNodeSqliteDriver,
	createNodeSqliteDriver,
	type NodeSqliteDriverOptions,
} from "./node-driver.js";
export {
	NATIVE_PRAGMAS,
	JOURNAL_SCHEMA_SQL,
	SCHEMA_VERSION,
} from "./schema.js";

export const HOBO_STORAGE_SQLITE_PACKAGE = "@hobo/storage-sqlite";
