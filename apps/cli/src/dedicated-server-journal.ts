import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_TENANT } from "@hobo/commands";
import { collectStream } from "@hobo/control-plane";
import type { DurableEventStore } from "@hobo/core";
import type { DedicatedServerTerms } from "@hobo/manifest-recipes";
import {
	createRuntimeLocalEventStore,
	defaultDbPath,
} from "@hobo/runtime-local";
import { projectStreamKey } from "./offer-journal.js";

export type ServerStepKind = "network" | "firewall" | "server";

export interface ServerProject {
	readonly home: string;
	readonly projectDir: string;
}

export interface ServerFacts {
	readonly region: string;
	readonly size: string;
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
}

export interface ServerHold {
	readonly projectDir: string;
	readonly offerDigest: string;
	readonly name: string;
	readonly providerId: string;
	readonly productId: string;
	readonly accountId: string;
	readonly terms: DedicatedServerTerms;
	readonly hourlyUsdMicros: number;
	readonly heldUsdMicros: number;
	readonly startedAtMs: number;
	readonly endsAtMs: number;
}

export type ServerSettings = Readonly<Record<string, string>>;

type PartEvent = { readonly kind: ServerStepKind; readonly atMs: number };

export type ServerEvent =
	| { readonly type: "server.Held"; readonly data: ServerHold }
	| {
			readonly type:
				| "server.PartSent"
				| "server.PartRefused"
				| "server.PartUnconfirmed"
				| "server.PartKept"
				| "server.PartRemoved";
			readonly data: PartEvent;
	  }
	| {
			readonly type: "server.PartConfirmed";
			readonly data: PartEvent & { readonly physicalId: string };
	  }
	| {
			readonly type: "server.AccessPrepared";
			readonly data: {
				readonly atMs: number;
				readonly settings: ServerSettings;
			};
	  }
	| {
			readonly type: "server.RemovalStarted" | "server.Closed";
			readonly data: { readonly atMs: number };
	  };

export interface ServerStep {
	readonly state:
		| "sent"
		| "refused"
		| "unconfirmed"
		| "confirmed"
		| "kept"
		| "removed";
	readonly atMs: number;
	readonly physicalId?: string;
	readonly everExisted: boolean;
}

export interface ServerRecord {
	readonly hold: ServerHold;
	readonly steps: ReadonlyMap<ServerStepKind, ServerStep>;
	readonly settings?: ServerSettings;
	readonly removing: boolean;
	readonly closed: boolean;
}

const STATES = {
	"server.PartSent": "sent",
	"server.PartRefused": "refused",
	"server.PartUnconfirmed": "unconfirmed",
	"server.PartConfirmed": "confirmed",
	"server.PartKept": "kept",
	"server.PartRemoved": "removed",
} as const satisfies Partial<Record<ServerEvent["type"], ServerStep["state"]>>;

const clock = { now: () => new Date().toISOString() };

export function serverDirectory({ home, projectDir }: ServerProject): string {
	return join(home, "servers", projectStreamKey(projectDir));
}

const STREAM = "server";

async function withStore<T>(
	directory: string,
	use: (store: DurableEventStore) => Promise<T>,
): Promise<T> {
	const store = createRuntimeLocalEventStore({
		dataDir: directory,
		clock,
	});
	try {
		return await use(store);
	} finally {
		store.close();
	}
}

function apply(
	record: ServerRecord | undefined,
	event: ServerEvent,
): ServerRecord {
	if (event.type === "server.Held")
		return {
			hold: event.data,
			steps: new Map(),
			removing: false,
			closed: false,
		};
	if (record === undefined)
		throw new Error("The server record does not start with its held amount.");
	switch (event.type) {
		case "server.AccessPrepared":
			return { ...record, settings: event.data.settings };
		case "server.RemovalStarted":
			return { ...record, removing: true };
		case "server.Closed":
			return { ...record, closed: true };
		default: {
			const { kind, atMs } = event.data;
			const earlier = record.steps.get(kind);
			const physicalId =
				event.type === "server.PartConfirmed"
					? event.data.physicalId
					: earlier?.physicalId;
			const steps = new Map(record.steps);
			steps.set(kind, {
				state: STATES[event.type],
				atMs,
				...(physicalId === undefined ? undefined : { physicalId }),
				everExisted:
					earlier?.everExisted === true ||
					event.type === "server.PartConfirmed",
			});
			return { ...record, steps };
		}
	}
}

export async function openServersWithoutProject(home: string): Promise<{
	readonly records: readonly ServerRecord[];
	readonly unreadable: number;
}> {
	const directory = join(home, "servers");
	const entries = await readdir(directory).catch(() => []);
	const read = await Promise.allSettled(
		entries.map((entry) => readRecordIn(join(directory, entry))),
	);
	return {
		records: read.flatMap((result) =>
			result.status === "fulfilled" &&
			result.value &&
			!result.value.closed &&
			!existsSync(result.value.hold.projectDir)
				? [result.value]
				: [],
		),
		unreadable: read.filter(({ status }) => status === "rejected").length,
	};
}

export const readServerRecord = (
	project: ServerProject,
): Promise<ServerRecord | undefined> => readRecordIn(serverDirectory(project));

async function readRecordIn(
	directory: string,
): Promise<ServerRecord | undefined> {
	if (!existsSync(defaultDbPath(directory))) return undefined;
	const events = await withStore(directory, (store) =>
		collectStream(store, STREAM),
	);
	return events.reduce<ServerRecord | undefined>(
		(record, { type, data }) => apply(record, { type, data } as ServerEvent),
		undefined,
	);
}

export async function appendServerEvent(
	project: ServerProject,
	event: ServerEvent,
): Promise<void> {
	await withStore(serverDirectory(project), async (store) => {
		const seq = (await collectStream(store, STREAM)).at(-1)?.seq ?? 0;
		await store.append(STREAM, [event], {
			expectedSeq: seq,
			actor: { kind: "service", id: "hobo.dedicated-server" },
			tenant: DEFAULT_TENANT,
		});
	});
}
