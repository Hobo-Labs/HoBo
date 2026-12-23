import { randomUUID } from "node:crypto";
import type {
	AsyncActorLease,
	AsyncActorLeaseHost,
	FoldEvent,
} from "@hobo/core";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import {
	copyFoldEvent,
	DaprLeaseConflictError,
	DaprStaleFenceError,
} from "./actor-host.js";
import type { DaprRuntimeConfig } from "./types.js";

export type DaprFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface DaprActorJournalOptions {
	readonly config: DaprRuntimeConfig;
	readonly stateStoreName: string;
	readonly leaseTtlMs?: number;
	readonly requestTimeoutMs?: number;
	readonly nowMs?: () => number;
	readonly fetch?: DaprFetch;
}

export interface DaprActorAppend {
	readonly eventId: string;
	readonly expectedRevision: number;
	readonly event: FoldEvent;
}

export interface DaprActorAppendReceipt {
	readonly revision: number;
	readonly duplicate: boolean;
}

export interface DaprRecordedEvent {
	readonly eventId: string;
	readonly event: FoldEvent;
}

export interface DaprActorPage {
	readonly revision: number;
	readonly events: readonly DaprRecordedEvent[];
}

export interface DaprActorJournal extends AsyncActorLeaseHost {
	append(
		key: string,
		lease: AsyncActorLease,
		input: DaprActorAppend,
	): Promise<DaprActorAppendReceipt>;
	read(
		key: string,
		page?: { readonly afterRevision?: number; readonly limit?: number },
	): Promise<DaprActorPage>;
}

export class DaprRevisionConflictError extends Error {
	constructor(key: string, expected: number, actual: number) {
		super(
			`dapr actor journal ${key} is at revision ${actual}, not ${expected}`,
		);
		this.name = "DaprRevisionConflictError";
	}
}

export class DaprStateError extends Error {
	constructor(
		readonly operation: "acquire" | "append" | "read" | "release",
		cause: Error,
		readonly requiresReconciliation: boolean,
	) {
		super(
			`dapr actor journal ${operation} ${requiresReconciliation ? "has an unknown outcome" : "failed"}: ${cause.message}`,
			{ cause },
		);
		this.name = "DaprStateError";
	}
}

class DaprdResponseError extends Error {
	constructor(
		readonly status: number,
		detail: string,
	) {
		super(`daprd answered ${status}: ${detail}`);
		this.name = "DaprdResponseError";
	}
}

interface JournalHead {
	readonly epoch: number;
	readonly revision: number;
	readonly holderId: string;
	readonly grantId: string;
	readonly expiresAtMs: number;
	readonly latest?: DaprRecordedEvent;
}

interface StoredHead {
	readonly head: JournalHead;
	readonly etag: string | undefined;
}

interface FailedWrite {
	readonly error: Error;
	readonly etag: string | undefined;
	readonly grantId: string;
}

const READ_PARALLELISM = 10;
const NEW_HEAD: JournalHead = {
	epoch: 0,
	revision: 0,
	holderId: "",
	grantId: "",
	expiresAtMs: 0,
};
const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const MAX_LEASE_TTL_MS = 86_400_000;
const MAX_EVENT_BYTES = 1_048_576;
const MAX_HOLDER_ID_LENGTH = 512;
const MAX_PAGE = 100;
const JSON_HEADERS = { "content-type": "application/json" };

const asError = <T>(cause: T): Error =>
	cause instanceof Error ? cause : new Error(String(cause));

function requireCount(
	value: JsonValue | undefined,
	field: string,
	minimum = 0,
): number {
	if (!isJsonNumber(value) || !Number.isSafeInteger(value) || value < minimum)
		throw new TypeError(`${field} must be an integer of at least ${minimum}`);
	return value;
}

function requireText(value: JsonValue | undefined, field: string): string {
	if (!isJsonString(value) || !value.trim())
		throw new TypeError(`${field} must be a non-empty string`);
	return value;
}

function parseHead(text: string): JournalHead {
	const value = parseJsonValue(text);
	if (!isJsonObject(value))
		throw new TypeError("journal head must be an object");
	const revision = requireCount(value.revision, "journal head revision");
	return {
		epoch: requireCount(value.epoch, "journal head epoch", 1),
		revision,
		holderId: requireText(value.holderId, "journal head holderId"),
		grantId: requireText(value.grantId, "journal head grantId"),
		expiresAtMs: requireCount(value.expiresAtMs, "journal head expiresAtMs"),
		...(revision > 0 && { latest: parseRecordedEvent(value.latest) }),
	};
}

function parseRecordedEvent(value: JsonValue | undefined): DaprRecordedEvent {
	if (!isJsonObject(value))
		throw new TypeError("journal event must be an object");
	return {
		eventId: requireText(value.eventId, "journal event eventId"),
		event: copyFoldEvent(value.event),
	};
}

function canonicalJson(value: JsonValue): string {
	return JSON.stringify(value, (_key, nested: JsonValue) =>
		isJsonObject(nested)
			? Object.fromEntries(
					Object.entries(nested).sort(([left], [right]) =>
						left < right ? -1 : 1,
					),
				)
			: nested,
	);
}

const LONE_SURROGATE_ESCAPE = /(?<!\\)(?:\\\\)*\\ud[89a-f]/u;

function requireWellFormed(value: JsonValue, field: string): void {
	if (LONE_SURROGATE_ESCAPE.test(JSON.stringify(value)))
		throw new TypeError(`${field} must contain well-formed Unicode`);
}

const wasRefused = (error: Error): boolean =>
	error instanceof DaprdResponseError &&
	error.status >= 400 &&
	error.status < 500 &&
	error.status !== 408;

export function createDaprActorJournal(
	options: DaprActorJournalOptions,
): DaprActorJournal {
	const leaseTtlMs = requireCount(
		options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
		"leaseTtlMs",
		1,
	);
	if (leaseTtlMs > MAX_LEASE_TTL_MS)
		throw new RangeError(`leaseTtlMs must be at most ${MAX_LEASE_TTL_MS}`);
	const requestTimeoutMs = requireCount(
		options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
		"requestTimeoutMs",
		1,
	);
	const clock = options.nowMs ?? Date.now;
	const nowMs = () => requireCount(Math.floor(clock()), "nowMs");
	const send: DaprFetch = options.fetch ?? fetch;
	const storeName = requireText(options.stateStoreName, "stateStoreName");
	const stateUrl = `${options.config.httpEndpoint.replace(/\/+$/u, "")}/v1.0/state/${encodeURIComponent(storeName)}`;
	const grants = new WeakMap<AsyncActorLease, string>();

	const scope = [options.config.tenantId, options.config.campId]
		.map(encodeURIComponent)
		.join(":");
	const stateKey = (key: string, suffix: string) =>
		`hobo-actor:${scope}:${encodeURIComponent(requireText(key, "actor key"))}:${suffix}`;
	const headKey = (key: string) => stateKey(key, "head");
	const eventKey = (key: string, revision: number) =>
		stateKey(key, `event:${revision}`);

	async function call(url: string, init: RequestInit): Promise<Response> {
		const response = await send(url, {
			...init,
			signal: AbortSignal.timeout(requestTimeoutMs),
		});
		if (response.ok) return response;
		throw new DaprdResponseError(response.status, await response.text());
	}

	const post = (url: string, body: string) =>
		call(url, { method: "POST", headers: JSON_HEADERS, body });

	async function readState(
		key: string,
	): Promise<{ text: string; etag: string } | undefined> {
		const response = await call(
			`${stateUrl}/${encodeURIComponent(key)}?consistency=strong`,
			{ method: "GET" },
		);
		if (response.status === 204) return undefined;
		const etag = response.headers.get("etag");
		if (!etag)
			throw new Error(`state store ${storeName} returned no ETag for ${key}`);
		return { text: await response.text(), etag };
	}

	async function readHead(key: string): Promise<StoredHead> {
		const stored = await readState(headKey(key));
		return stored === undefined
			? { head: NEW_HEAD, etag: undefined }
			: { head: parseHead(stored.text), etag: stored.etag };
	}

	async function writeHead(
		key: string,
		etag: string | undefined,
		{ latest, ...head }: JournalHead,
	): Promise<void> {
		await post(
			stateUrl,
			JSON.stringify([
				{
					key: headKey(key),
					value: { ...head, ...(latest && { latest }) },
					...(etag !== undefined && { etag }),
					options: { concurrency: "first-write", consistency: "strong" },
				},
			]),
		);
	}

	async function archiveLatest(
		key: string,
		{ revision, latest }: JournalHead,
	): Promise<void> {
		if (latest === undefined) return;
		await post(
			stateUrl,
			JSON.stringify([
				{
					key: eventKey(key, revision),
					value: latest,
					options: { concurrency: "last-write", consistency: "strong" },
				},
			]),
		);
	}

	async function readForWrite(
		operation: DaprStateError["operation"],
		key: string,
		failed?: FailedWrite,
	): Promise<StoredHead> {
		try {
			return await readHead(key);
		} catch (cause) {
			throw new DaprStateError(
				operation,
				asError(cause),
				failed !== undefined && !wasRefused(failed.error),
			);
		}
	}

	function requireSettled(
		operation: DaprStateError["operation"],
		{ etag }: StoredHead,
		failed: FailedWrite | undefined,
	): void {
		if (failed !== undefined && failed.etag === etag)
			throw new DaprStateError(
				operation,
				failed.error,
				!wasRefused(failed.error),
			);
	}

	function requireLiveLease(
		{ head }: StoredHead,
		lease: AsyncActorLease,
		grantId: string,
	): void {
		if (head.grantId !== grantId || BigInt(head.epoch) !== lease.fenceToken)
			throw new DaprStaleFenceError(
				`stale fence for ${lease.key}: token ${lease.fenceToken}`,
			);
		if (head.expiresAtMs <= nowMs())
			throw new DaprStaleFenceError(`lease expired for ${lease.key}`);
	}

	async function release(
		key: string,
		grantId: string,
		failed?: FailedWrite,
	): Promise<void> {
		const stored = await readForWrite("release", key, failed);
		const { head, etag } = stored;
		if (head.grantId !== grantId || head.expiresAtMs === 0) return;
		requireSettled("release", stored, failed);
		try {
			await writeHead(key, etag, { ...head, expiresAtMs: 0 });
		} catch (cause) {
			await release(key, grantId, { error: asError(cause), etag, grantId });
		}
	}

	function grantLease(
		key: string,
		{ epoch, holderId, grantId, expiresAtMs }: JournalHead,
	): AsyncActorLease {
		const lease: AsyncActorLease = Object.freeze({
			key,
			holderId,
			fenceToken: BigInt(epoch),
			expiresAt: new Date(expiresAtMs).toISOString(),
			async revalidate() {
				requireLiveLease(await readForWrite("read", key), lease, grantId);
			},
			release: () => release(key, grantId),
		});
		grants.set(lease, grantId);
		return lease;
	}

	async function acquire(
		key: string,
		holderId: string,
		failed?: FailedWrite,
	): Promise<AsyncActorLease> {
		const stored = await readForWrite("acquire", key, failed);
		const { head, etag } = stored;
		if (failed?.grantId === head.grantId) return grantLease(key, head);
		requireSettled("acquire", stored, failed);
		if (head.expiresAtMs > nowMs())
			throw new DaprLeaseConflictError(
				`dapr actor placement conflict for ${key}: held by ${head.holderId}`,
			);
		const grantId = randomUUID();
		const granted: JournalHead = {
			...head,
			epoch: requireCount(head.epoch + 1, "actor fence", 1),
			holderId,
			grantId,
			expiresAtMs: nowMs() + leaseTtlMs,
		};
		try {
			await writeHead(key, etag, granted);
		} catch (cause) {
			return acquire(key, holderId, { error: asError(cause), etag, grantId });
		}
		return grantLease(key, granted);
	}

	async function recordedAt(
		key: string,
		{ head }: StoredHead,
		revision: number,
	): Promise<DaprRecordedEvent> {
		if (head.latest !== undefined && head.revision === revision)
			return head.latest;
		return archivedAt(key, revision);
	}

	async function archivedAt(
		key: string,
		revision: number,
	): Promise<DaprRecordedEvent> {
		const stored = await readState(eventKey(key, revision));
		if (stored === undefined)
			throw new Error(`dapr actor journal ${key} has no event ${revision}`);
		return parseRecordedEvent(parseJsonValue(stored.text));
	}

	async function append(
		key: string,
		lease: AsyncActorLease,
		grantId: string,
		input: DaprActorAppend,
		failed?: FailedWrite,
	): Promise<DaprActorAppendReceipt> {
		const stored = await readForWrite("append", key, failed);
		const { head, etag } = stored;
		const revision = input.expectedRevision + 1;
		const latest = { eventId: input.eventId, event: input.event };
		if (head.revision >= revision) {
			let recorded: DaprRecordedEvent;
			try {
				recorded = await recordedAt(key, stored, revision);
			} catch (cause) {
				throw new DaprStateError(
					"append",
					asError(cause),
					failed !== undefined,
				);
			}
			if (
				recorded.eventId === latest.eventId &&
				canonicalJson(recorded.event) === canonicalJson(latest.event)
			)
				return { revision, duplicate: failed === undefined };
		}
		requireSettled("append", stored, failed);
		requireLiveLease(stored, lease, grantId);
		if (head.revision !== input.expectedRevision)
			throw new DaprRevisionConflictError(
				key,
				input.expectedRevision,
				head.revision,
			);
		try {
			await archiveLatest(key, head);
		} catch (cause) {
			throw new DaprStateError("append", asError(cause), false);
		}
		try {
			await writeHead(key, etag, { ...head, revision, latest });
		} catch (cause) {
			return append(key, lease, grantId, input, {
				error: asError(cause),
				etag,
				grantId,
			});
		}
		return { revision, duplicate: false };
	}

	async function readPage(
		key: string,
		afterRevision: number,
		limit: number,
	): Promise<DaprActorPage> {
		const { revision, latest } = (await readHead(key)).head;
		const end = Math.min(afterRevision + limit, revision);
		const archived = Array.from(
			{ length: Math.max(0, Math.min(end, revision - 1) - afterRevision) },
			(_, index) => eventKey(key, afterRevision + index + 1),
		);
		const byKey = await readArchived(archived);
		const recorded: DaprRecordedEvent[] = [];
		for (let start = 0; start < archived.length; start += READ_PARALLELISM)
			recorded.push(
				...(await Promise.all(
					archived
						.slice(start, start + READ_PARALLELISM)
						.map(async (name, offset) => {
							const found = byKey.get(name) ?? undefined;
							return found === undefined
								? archivedAt(key, afterRevision + start + offset + 1)
								: parseRecordedEvent(found);
						}),
				)),
			);
		return {
			revision,
			events: [
				...recorded,
				...(latest !== undefined && end === revision && end > afterRevision
					? [latest]
					: []),
			],
		};
	}

	async function readArchived(
		keys: readonly string[],
	): Promise<ReadonlyMap<string, JsonValue | undefined>> {
		if (keys.length === 0) return new Map();
		const response = await post(
			`${stateUrl}/bulk`,
			JSON.stringify({ keys, parallelism: READ_PARALLELISM }),
		);
		const items = parseJsonValue(await response.text());
		if (!isJsonArray(items))
			throw new TypeError("bulk state response must be an array");
		return new Map(
			items
				.filter((item) => isJsonObject(item))
				.map((item) => [String(item.key), item.data]),
		);
	}

	const journal: DaprActorJournal = {
		async acquire(key, { holderId }) {
			requireWellFormed(requireText(holderId, "holderId"), "holderId");
			if (holderId.length > MAX_HOLDER_ID_LENGTH)
				throw new RangeError(
					`holderId must be at most ${MAX_HOLDER_ID_LENGTH} characters`,
				);
			return acquire(key, holderId);
		},

		async append(key, lease, input) {
			const grantId = grants.get(lease);
			if (grantId === undefined || lease.key !== key)
				throw new DaprStaleFenceError(
					`stale fence for ${key}: token ${lease.fenceToken}`,
				);
			const eventId = requireText(input.eventId, "eventId");
			const event = copyFoldEvent(input.event);
			requireWellFormed(eventId, "eventId");
			requireWellFormed(event, "event");
			const bytes = Buffer.byteLength(JSON.stringify({ eventId, event }));
			if (bytes > MAX_EVENT_BYTES)
				throw new RangeError(
					`event is ${bytes} bytes; the limit is ${MAX_EVENT_BYTES}`,
				);
			return append(key, lease, grantId, {
				eventId,
				event,
				expectedRevision: requireCount(
					input.expectedRevision,
					"expectedRevision",
				),
			});
		},

		async read(key, page = {}) {
			const afterRevision = requireCount(
				page.afterRevision ?? 0,
				"afterRevision",
			);
			const limit = requireCount(page.limit ?? MAX_PAGE, "limit", 1);
			if (limit > MAX_PAGE)
				throw new RangeError(`limit must be at most ${MAX_PAGE}`);
			try {
				return await readPage(key, afterRevision, limit);
			} catch (cause) {
				throw new DaprStateError("read", asError(cause), false);
			}
		},
	};
	return Object.freeze(journal);
}
