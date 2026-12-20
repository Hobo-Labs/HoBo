import { formatDecimal128 } from "./decimal.js";
import { MONGO_SERVER_CODES, MongoCommandError } from "./errors.js";
import type {
	MongoAwaitTransactionsRequest,
	MongoBulkWriteRequest,
	MongoBulkWriteResult,
	MongoChangeBatch,
	MongoChangeEvent,
	MongoEnsureCollectionRequest,
	MongoExecutor,
	MongoFindRequest,
	MongoFindResult,
	MongoIdSelector,
	MongoKeyMatch,
	MongoSession,
	MongoWriteOperation,
} from "./executor.js";
import {
	binaryOf,
	doubleText,
	type MongoBsonType,
	type MongoDocument,
	type MongoValue,
	mongoTypeOf,
	wrappedText,
} from "./extended-json.js";
import {
	freezeJson,
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "./json.js";

const BAD_VALUE = 2;
const TOKEN_PATTERN = /^82[0-9A-F]{16}$/u;
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

function refuse(code: number, codeName: string): never {
	throw new MongoCommandError({ code, codeName });
}

function storedText(text: string): string {
	return Buffer.from(text, "utf8").toString("utf8");
}

const INTEGER_TEXT = /^-?(?:0|[1-9][0-9]{0,18})$/u;

function checkedInteger(value: MongoValue, type: "int" | "long"): bigint {
	const text = wrappedText(
		value,
		type === "int" ? "$numberInt" : "$numberLong",
	);
	if (text === undefined || !INTEGER_TEXT.test(text))
		refuse(BAD_VALUE, "BSONError");
	const integer = BigInt(text);
	if (BigInt.asIntN(type === "int" ? 32 : 64, integer) !== integer)
		refuse(BAD_VALUE, "BSONError");
	return integer;
}

function checkedDouble(value: MongoValue): number {
	const text = wrappedText(value, "$numberDouble");
	if (text === undefined) refuse(BAD_VALUE, "BSONError");
	const parsed = Number(text);
	if (exactSpecial(text) !== undefined) return parsed;
	const match = DECIMAL_NUMBER.exec(text);
	if (
		!match ||
		!Number.isFinite(parsed) ||
		(parsed === 0 && /[1-9]/u.test((match[2] ?? "") + (match[3] ?? "")))
	)
		refuse(BAD_VALUE, "BSONError");
	return parsed;
}

function checkedDecimal(value: MongoValue): string {
	const text = wrappedText(value, "$numberDecimal") ?? "";
	if (/^-?(NaN|Infinity)$/u.test(text)) return text;
	return formatDecimal128(text) ?? refuse(BAD_VALUE, "BSONError");
}

function storedWrapper(value: MongoDocument, type: MongoBsonType): MongoValue {
	if (type === "int" || type === "long") {
		checkedInteger(value, type);
		return value;
	}
	if (type === "date") {
		exactDateOf(value);
		return value;
	}
	if (type === "double") {
		return { $numberDouble: doubleText(checkedDouble(value)) };
	}
	if (type === "decimal") return { $numberDecimal: checkedDecimal(value) };
	if (type === "binData") {
		const binary = binaryOf(value) ?? refuse(BAD_VALUE, "BSONError");
		return {
			$binary: {
				base64: Buffer.from(binary.base64, "base64").toString("base64"),
				subType: binary.subType,
			},
		};
	}
	return value;
}

function stored(value: MongoValue): MongoValue {
	if (value === null || isJsonBoolean(value)) return value;
	if (isJsonString(value)) return storedText(value);
	if (isJsonNumber(value)) {
		const type = mongoTypeOf(value);
		if (type === "int") return { $numberInt: String(value) };
		if (type === "long") return { $numberLong: BigInt(value).toString() };
		return { $numberDouble: doubleText(value) };
	}
	if (isJsonArray(value)) return value.map((item) => stored(item));
	const type = mongoTypeOf(value);
	if (type === "other") return refuse(BAD_VALUE, "BSONError");
	if (type !== "object") return storedWrapper(value, type);
	return Object.fromEntries(
		Object.keys(value).map((key) => {
			if (key.includes("\u0000")) refuse(BAD_VALUE, "BSONError");
			return [storedText(key), stored(value[key] ?? null)];
		}),
	);
}

function bsonSize(value: MongoValue): number {
	if (value === null) return 0;
	if (isJsonBoolean(value)) return 1;
	if (isJsonString(value)) return 4 + Buffer.byteLength(value, "utf8") + 1;
	if (isJsonArray(value)) {
		return value.reduce<number>(
			(total, item, index) =>
				total + 1 + String(index).length + 1 + bsonSize(item),
			5,
		);
	}
	const type = mongoTypeOf(value);
	if (type === "int") return 4;
	if (type === "decimal") return 16;
	if (type === "minKey" || type === "maxKey") return 0;
	if (type === "binData") {
		const bytes = Buffer.from(binaryOf(value)?.base64 ?? "", "base64");
		return 4 + 1 + bytes.length;
	}
	if (type !== "object" || !isJsonObject(value)) return 8;
	return Object.keys(value).reduce(
		(total, key) =>
			total +
			1 +
			Buffer.byteLength(key, "utf8") +
			1 +
			bsonSize(value[key] ?? null),
		5,
	);
}

function storedDocument(document: MongoDocument): MongoDocument {
	const value = stored(document);
	if (!isJsonObject(value) || value._id === undefined) {
		return refuse(BAD_VALUE, "BadValue");
	}
	if (bsonSize(value) >= MAX_DOCUMENT_BYTES) {
		refuse(MONGO_SERVER_CODES.bsonObjectTooLarge, "BSONObjectTooLarge");
	}
	return freezeJson(value);
}

const TYPE_RANK: Readonly<Record<MongoBsonType, number>> = Object.freeze({
	minKey: 0,
	null: 1,
	int: 2,
	long: 2,
	double: 2,
	decimal: 2,
	string: 3,
	object: 4,
	array: 5,
	binData: 6,
	bool: 8,
	date: 9,
	other: 10,
	maxKey: 127,
});

export function compareUtf8Bytes(left: string, right: string): number {
	return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

const NUMERIC_RANK = Object.freeze({
	nan: 0,
	negativeInfinity: 1,
	finite: 2,
	positiveInfinity: 3,
});

type ExactNumber = Readonly<{
	rank: number;
	coefficient: bigint;
	exponent: number;
}>;

const EXACT_NAN: ExactNumber = Object.freeze({
	rank: NUMERIC_RANK.nan,
	coefficient: 0n,
	exponent: 0,
});

const DECIMAL_NUMBER =
	/^([+-]?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/u;

function exactSpecial(text: string): ExactNumber | undefined {
	if (text === "Infinity" || text === "+Infinity")
		return {
			rank: NUMERIC_RANK.positiveInfinity,
			coefficient: 0n,
			exponent: 0,
		};
	if (text === "-Infinity")
		return {
			rank: NUMERIC_RANK.negativeInfinity,
			coefficient: 0n,
			exponent: 0,
		};
	return text === "NaN" || text === "-NaN" ? EXACT_NAN : undefined;
}

function exactDouble(value: number): ExactNumber {
	if (Number.isNaN(value)) return EXACT_NAN;
	if (!Number.isFinite(value)) return exactSpecial(String(value)) ?? EXACT_NAN;
	let scaled = value;
	let halvings = 0;
	while (!Number.isInteger(scaled)) {
		scaled *= 2;
		halvings += 1;
	}
	return {
		rank: NUMERIC_RANK.finite,
		coefficient: BigInt(scaled) * 5n ** BigInt(halvings),
		exponent: -halvings,
	};
}

function exactDecimal(text: string): ExactNumber {
	const special = exactSpecial(text);
	if (special !== undefined) return special;
	const match = DECIMAL_NUMBER.exec(text);
	if (match === null) refuse(BAD_VALUE, "BSONError");
	const fraction = match[3] ?? "";
	const magnitude = BigInt(`${match[2] ?? "0"}${fraction}`);
	return {
		rank: NUMERIC_RANK.finite,
		coefficient: match[1] === "-" ? -magnitude : magnitude,
		exponent: Number(match[4] ?? "0") - fraction.length,
	};
}

function exactNumberOf(value: MongoValue): ExactNumber {
	if (isJsonNumber(value)) return exactDouble(value);
	const type = mongoTypeOf(value);
	if (type === "int" || type === "long") {
		return {
			rank: NUMERIC_RANK.finite,
			coefficient: checkedInteger(value, type),
			exponent: 0,
		};
	}
	if (type === "double") return exactDouble(checkedDouble(value));
	return exactDecimal(checkedDecimal(value));
}

function compareExactNumbers(left: ExactNumber, right: ExactNumber): number {
	if (left.rank !== right.rank || left.rank !== NUMERIC_RANK.finite)
		return Math.sign(left.rank - right.rank);
	const shared = Math.min(left.exponent, right.exponent);
	const leftScaled = left.coefficient * 10n ** BigInt(left.exponent - shared);
	const rightScaled =
		right.coefficient * 10n ** BigInt(right.exponent - shared);
	if (leftScaled === rightScaled) return 0;
	return leftScaled < rightScaled ? -1 : 1;
}

export function compareMongoValues(
	left: MongoValue,
	right: MongoValue,
): number {
	const leftType = mongoTypeOf(left);
	const rightType = mongoTypeOf(right);
	const rank = TYPE_RANK[leftType] - TYPE_RANK[rightType];
	if (rank !== 0) return rank;
	if (isJsonString(left) && isJsonString(right)) {
		return compareUtf8Bytes(left, right);
	}
	if (isJsonBoolean(left) && isJsonBoolean(right)) {
		return Number(left) - Number(right);
	}
	if (isJsonArray(left) && isJsonArray(right)) {
		for (let index = 0; index < left.length && index < right.length; index++) {
			const order = compareMongoValues(
				left[index] ?? null,
				right[index] ?? null,
			);
			if (order !== 0) return order;
		}
		return left.length - right.length;
	}
	if (leftType === "object" && isJsonObject(left) && isJsonObject(right)) {
		const leftKeys = Object.keys(left);
		const rightKeys = Object.keys(right);
		for (
			let index = 0;
			index < leftKeys.length && index < rightKeys.length;
			index++
		) {
			const leftKey = leftKeys[index] ?? "";
			const rightKey = rightKeys[index] ?? "";
			const leftValue = left[leftKey] ?? null;
			const rightValue = right[rightKey] ?? null;
			const order =
				TYPE_RANK[mongoTypeOf(leftValue)] -
					TYPE_RANK[mongoTypeOf(rightValue)] ||
				compareUtf8Bytes(leftKey, rightKey) ||
				compareMongoValues(leftValue, rightValue);
			if (order !== 0) return order;
		}
		return leftKeys.length - rightKeys.length;
	}
	if (leftType === "binData") {
		const a = binaryOf(left);
		const b = binaryOf(right);
		if (a !== undefined && b !== undefined) {
			const leftBytes = Buffer.from(a.base64, "base64");
			const rightBytes = Buffer.from(b.base64, "base64");
			return (
				leftBytes.length - rightBytes.length ||
				compareUtf8Bytes(a.subType, b.subType) ||
				Buffer.compare(leftBytes, rightBytes)
			);
		}
	}
	if (TYPE_RANK[leftType] === TYPE_RANK.int || leftType === "date") {
		return compareExactNumbers(
			leftType === "date" ? exactDateOf(left) : exactNumberOf(left),
			rightType === "date" ? exactDateOf(right) : exactNumberOf(right),
		);
	}
	return compareUtf8Bytes(JSON.stringify(left), JSON.stringify(right));
}

function exactDateOf(value: MongoValue): ExactNumber {
	const date = isJsonObject(value) ? value.$date : undefined;
	if (date === undefined || mongoTypeOf(date) !== "long")
		refuse(BAD_VALUE, "BSONError");
	return exactNumberOf(date);
}

function numericIdentity(value: ExactNumber): string {
	if (value.rank !== NUMERIC_RANK.finite) return String(value.rank);
	let { coefficient, exponent } = value;
	if (coefficient === 0n) return "0e0";
	while (coefficient % 10n === 0n) {
		coefficient /= 10n;
		exponent += 1;
	}
	return `${coefficient}e${exponent}`;
}

/** Identity of an `_id`: field order is significant, as it is in BSON. */
function slotOf(id: MongoValue): string {
	return JSON.stringify(id, (_key, value: MongoValue) =>
		TYPE_RANK[mongoTypeOf(value)] === TYPE_RANK.int
			? { $numeric: numericIdentity(exactNumberOf(value)) }
			: value,
	);
}

const RULE_KEYWORDS = new Set([
	"bsonType",
	"required",
	"properties",
	"additionalProperties",
	"pattern",
]);

function stringList(value: MongoValue | undefined): readonly string[] {
	if (isJsonString(value)) return [value];
	if (isJsonArray(value)) return value.filter((entry) => isJsonString(entry));
	return [];
}

function satisfies(value: MongoValue, rule: MongoValue): boolean {
	if (!isJsonObject(rule)) return refuse(BAD_VALUE, "FailedToParse");
	for (const keyword of Object.keys(rule)) {
		if (!RULE_KEYWORDS.has(keyword)) refuse(BAD_VALUE, "FailedToParse");
	}
	const type = mongoTypeOf(value);
	const allowed = stringList(rule.bsonType);
	if (allowed.length > 0 && !allowed.includes(type)) return false;
	if (isJsonString(value) && isJsonString(rule.pattern)) {
		if (!new RegExp(rule.pattern, "u").test(value)) return false;
	}
	if (type !== "object" || !isJsonObject(value)) return true;
	if (stringList(rule.required).some((name) => value[name] === undefined)) {
		return false;
	}
	const properties = isJsonObject(rule.properties) ? rule.properties : {};
	return Object.keys(value).every((name) => {
		const property = properties[name];
		if (property === undefined) return rule.additionalProperties !== false;
		return satisfies(value[name] ?? null, property);
	});
}

function assertValid(
	document: MongoDocument,
	validator: MongoDocument | undefined,
): void {
	if (validator === undefined) return;
	const keywords = Object.keys(validator);
	if (keywords.length === 0) return;
	const rule = validator.$jsonSchema;
	if (keywords.length !== 1 || rule === undefined) {
		refuse(BAD_VALUE, "FailedToParse");
	}
	if (!satisfies(document, rule)) {
		refuse(
			MONGO_SERVER_CODES.documentValidationFailure,
			"DocumentValidationFailure",
		);
	}
}

interface Collection {
	validator: MongoDocument | undefined;
	changeImages: boolean;
	documents: ReadonlyMap<string, MongoDocument>;
	readonly changedAt: Map<string, number>;
}

interface LoggedChange {
	readonly sequence: number;
	readonly collection: string;
	readonly operation: string;
	readonly id?: MongoValue;
	readonly document?: MongoDocument;
	readonly transaction?: string;
}

type PendingChange = Omit<LoggedChange, "sequence" | "transaction">;

interface OpenTransaction {
	readonly identity: string;
	readonly touched: Set<string>;
	readonly finished: Promise<void>;
	finish(): void;
	conflict?: WriteConflict;
}

interface WriteConflict {
	readonly error: MongoCommandError;
	readonly settled?: Promise<void>;
}

class HeldByTransaction extends Error {
	readonly settled: Promise<void>;

	constructor(settled: Promise<void>) {
		super("the document is held by an open transaction");
		this.settled = settled;
	}
}

interface UnitOfWork {
	find(request: MongoFindRequest): MongoFindResult;
	bulkWrite(request: MongoBulkWriteRequest): MongoBulkWriteResult;
	commit(): void;
}

type Overlay = Map<string, Map<string, MongoDocument | undefined>>;

interface WriteTally {
	inserted: number;
	replaced: number;
	deleted: number;
}

function tokenOf(sequence: number): string {
	return `82${sequence.toString(16).toUpperCase().padStart(16, "0")}`;
}

function sequenceOf(token: string): number {
	if (!TOKEN_PATTERN.test(token)) {
		return refuse(MONGO_SERVER_CODES.invalidResumeToken, "InvalidResumeToken");
	}
	return Number.parseInt(token.slice(2), 16);
}

function inRange(
	id: MongoValue,
	after: MongoValue | undefined,
	before: MongoValue | undefined,
): boolean {
	return (
		(after === undefined || compareMongoValues(id, after) > 0) &&
		(before === undefined || compareMongoValues(id, before) < 0)
	);
}

function valueAt(root: MongoValue, path: string): MongoValue | undefined {
	let current: MongoValue | undefined = root;
	for (const segment of path.split(".")) {
		if (!isJsonObject(current)) return undefined;
		current = current[segment];
	}
	return current;
}

function keyMatches(
	id: MongoValue | undefined,
	where: MongoKeyMatch | undefined,
): boolean {
	if (where === undefined || id === undefined) return true;
	const found = valueAt({ _id: id }, where.path);
	return (
		found !== undefined && compareMongoValues(found, stored(where.equals)) === 0
	);
}

function commitLatency(): Promise<void> {
	return new Promise((resolve) => {
		setImmediate(resolve);
	});
}

function openTransaction(identity: string): OpenTransaction {
	let finish = (): void => undefined;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { identity, touched: new Set(), finished, finish: () => finish() };
}

export interface MemoryMongoExecutor extends MongoExecutor {
	dropCollection(collection: string): Promise<void>;
}

export function createMemoryMongoExecutor(): MemoryMongoExecutor {
	const collections = new Map<string, Collection>();
	const log: LoggedChange[] = [];
	const open = new Set<OpenTransaction>();
	const held = new Map<string, Map<string, OpenTransaction>>();
	let sequence = 0;
	let commits = 0;
	let transactions = 0;

	const collection = (name: string): Collection => {
		const existing = collections.get(name);
		if (existing !== undefined) return existing;
		const created: Collection = {
			validator: undefined,
			changeImages: false,
			documents: new Map(),
			changedAt: new Map(),
		};
		collections.set(name, created);
		return created;
	};

	const append = (change: PendingChange, transaction?: string): void => {
		sequence += 1;
		log.push({
			...change,
			sequence,
			...(transaction === undefined ? undefined : { transaction }),
		});
	};

	const unit = (owner?: OpenTransaction): UnitOfWork => {
		const overlay: Overlay = new Map();
		const pending: PendingChange[] = [];
		let snapshot: Map<string, ReadonlyMap<string, MongoDocument>> | undefined;
		let snapshotCommit = 0;

		const base = (
			name: string,
		): ReadonlyMap<string, MongoDocument> | undefined => {
			if (owner === undefined) return collections.get(name)?.documents;
			if (snapshot === undefined) {
				snapshotCommit = commits;
				snapshot = new Map(
					[...collections].map(([key, value]) => [key, value.documents]),
				);
			}
			owner.touched.add(name);
			return snapshot.get(name);
		};

		const lookup = (name: string, slot: string): MongoDocument | undefined => {
			const committed = base(name)?.get(slot);
			const staged = overlay.get(name);
			return staged?.has(slot) ? staged.get(slot) : committed;
		};

		const view = (name: string): Map<string, MongoDocument> => {
			const merged = new Map(base(name) ?? []);
			for (const [slot, document] of overlay.get(name) ?? []) {
				if (document === undefined) merged.delete(slot);
				else merged.set(slot, document);
			}
			return merged;
		};

		const claim = (name: string, slot: string): void => {
			const holder = held.get(name)?.get(slot);
			if (owner === undefined) {
				if (holder !== undefined) throw new HeldByTransaction(holder.finished);
				return;
			}
			const changed = collections.get(name)?.changedAt.get(slot) ?? 0;
			if (
				(holder !== undefined && holder !== owner) ||
				changed > snapshotCommit
			) {
				const error = new MongoCommandError({
					code: MONGO_SERVER_CODES.writeConflict,
					codeName: "WriteConflict",
					labels: ["TransientTransactionError"],
				});
				owner.conflict =
					holder === undefined || holder === owner
						? { error }
						: { error, settled: holder.finished };
				throw error;
			}
			const slots = held.get(name) ?? new Map<string, OpenTransaction>();
			slots.set(slot, owner);
			held.set(name, slots);
		};

		const stage = (
			name: string,
			slot: string,
			document: MongoDocument | undefined,
		): void => {
			const staged = overlay.get(name) ?? new Map();
			staged.set(slot, document);
			overlay.set(name, staged);
		};

		const select = (
			name: string,
			selector: MongoIdSelector,
		): MongoDocument[] => {
			const matches =
				selector.kind === "ids"
					? [...new Set(selector.ids.map((id) => slotOf(stored(id))))].flatMap(
							(slot) => {
								const found = lookup(name, slot);
								return found === undefined ? [] : [found];
							},
						)
					: [...view(name).values()].filter((document) =>
							inRange(
								document._id ?? null,
								selector.after === undefined
									? undefined
									: stored(selector.after),
								selector.before === undefined
									? undefined
									: stored(selector.before),
							),
						);
			return matches.sort((left, right) =>
				compareMongoValues(left._id ?? null, right._id ?? null),
			);
		};

		const remove = (name: string, document: MongoDocument): void => {
			const id = document._id ?? null;
			claim(name, slotOf(id));
			stage(name, slotOf(id), undefined);
			pending.push({ collection: name, operation: "delete", id });
		};

		const apply = (
			name: string,
			operation: MongoWriteOperation,
			result: WriteTally,
		): void => {
			if (operation.kind === "delete") {
				for (const found of select(name, {
					kind: "ids",
					ids: [operation.id],
				})) {
					remove(name, found);
					result.deleted += 1;
				}
				return;
			}
			if (operation.kind === "deleteRange") {
				for (const found of select(name, { ...operation, kind: "range" })) {
					remove(name, found);
					result.deleted += 1;
				}
				return;
			}
			const document = storedDocument(operation.document);
			const id = document._id ?? null;
			const slot = slotOf(id);
			const existing = lookup(name, slot);
			claim(name, slot);
			if (operation.kind === "insert" && existing !== undefined) {
				refuse(MONGO_SERVER_CODES.duplicateKey, "DuplicateKey");
			}
			assertValid(document, collection(name).validator);
			if (existing === undefined) {
				result.inserted += 1;
				stage(name, slot, document);
				pending.push({
					collection: name,
					operation: "insert",
					id,
					document,
				});
				return;
			}
			result.replaced += 1;
			if (JSON.stringify(existing) === JSON.stringify(document)) return;
			stage(name, slot, document);
			pending.push({ collection: name, operation: "replace", id, document });
		};

		return {
			find(request) {
				const documents = select(request.collection, request.select);
				return {
					documents:
						request.limit === undefined
							? documents
							: documents.slice(0, request.limit),
				};
			},
			bulkWrite(request) {
				owner?.touched.add(request.collection);
				const result = { inserted: 0, replaced: 0, deleted: 0 };
				for (const operation of request.operations) {
					apply(request.collection, operation, result);
				}
				return result;
			},
			commit() {
				if (overlay.size === 0) return;
				commits += 1;
				for (const [name, staged] of overlay) {
					const target = collection(name);
					const next = new Map(target.documents);
					for (const [slot, document] of staged) {
						if (document === undefined) next.delete(slot);
						else next.set(slot, document);
						target.changedAt.set(slot, commits);
					}
					target.documents = next;
				}
				for (const change of pending) append(change, owner?.identity);
			},
		};
	};

	const write = async (
		request: MongoBulkWriteRequest,
	): Promise<MongoBulkWriteResult> => {
		for (;;) {
			const work = unit();
			try {
				const result = work.bulkWrite(request);
				work.commit();
				return result;
			} catch (cause) {
				if (!(cause instanceof HeldByTransaction)) {
					work.commit();
					throw cause;
				}
				await cause.settled;
			}
		}
	};

	const close = (transaction: OpenTransaction): void => {
		open.delete(transaction);
		for (const slots of held.values()) {
			for (const [slot, holder] of slots) {
				if (holder === transaction) slots.delete(slot);
			}
		}
		transaction.finish();
	};

	const transaction = async <T>(
		body: (session: MongoSession) => Promise<T>,
	): Promise<T> => {
		for (;;) {
			transactions += 1;
			const current = openTransaction(`memory:${transactions}`);
			open.add(current);
			const work = unit(current);
			const session: MongoSession = {
				find: async (request) => work.find(request),
				bulkWrite: async (request) => work.bulkWrite(request),
			};
			try {
				const result = await body(session);
				if (current.conflict !== undefined) throw current.conflict.error;
				await commitLatency();
				work.commit();
				return result;
			} catch (cause) {
				if (cause !== current.conflict?.error) throw cause;
			} finally {
				close(current);
			}
			await current.conflict?.settled;
		}
	};

	return {
		find: async (request) => unit().find(request),
		bulkWrite: write,
		async ensureCollection(request: MongoEnsureCollectionRequest) {
			const existing = collections.get(request.collection);
			const validator =
				request.validator === undefined
					? undefined
					: freezeJson(structuredClone(request.validator));
			if (existing === undefined) {
				collections.set(request.collection, {
					validator,
					changeImages: request.changeImages,
					documents: new Map(),
					changedAt: new Map(),
				});
				return { created: true };
			}
			if (validator !== undefined || request.changeImages) {
				existing.validator = validator;
				existing.changeImages = request.changeImages;
			}
			return { created: false };
		},
		transaction,
		async awaitTransactions(request: MongoAwaitTransactionsRequest) {
			await Promise.all(
				[...open]
					.filter((entry) => entry.touched.has(request.collection))
					.map((entry) => entry.finished),
			);
		},
		changeHead: async () => ({ token: tokenOf(sequence) }),
		async readChanges(request): Promise<MongoChangeBatch> {
			const after = sequenceOf(request.after);
			if (!Number.isInteger(request.limit) || request.limit < 1) {
				refuse(BAD_VALUE, "BadValue");
			}
			const matching = log.filter(
				(change) =>
					change.sequence > after &&
					change.collection === request.collection &&
					keyMatches(change.id, request.where),
			);
			const page = matching.slice(0, request.limit);
			const drained = matching.length <= request.limit;
			const last = page[page.length - 1];
			return {
				events: page.map(
					(change): MongoChangeEvent => ({
						token: tokenOf(change.sequence),
						operation: change.operation,
						...(change.id === undefined ? undefined : { id: change.id }),
						...(change.document === undefined
							? undefined
							: { document: change.document }),
						...(change.transaction === undefined
							? undefined
							: { transaction: change.transaction }),
					}),
				),
				token: tokenOf(
					drained ? Math.max(sequence, after) : (last?.sequence ?? after),
				),
				drained,
			};
		},
		async dropCollection(name: string) {
			if (!collections.delete(name)) return;
			append({ collection: name, operation: "drop" });
			append({ collection: name, operation: "invalidate" });
		},
		close: async () => undefined,
	};
}
