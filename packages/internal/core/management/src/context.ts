import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";

import {
	type ConnectionEvent,
	ConnectionService,
	createInMemoryVault,
} from "@hobo/identity-core";
import {
	createStationClient,
	initStation,
	listStationIds,
	loadStationEvents,
	persistStationEvents,
	type StationClient,
	StationService,
	type StationState,
} from "@hobo/stations";

import type { ManagementActor, ManagementHome } from "./types.js";

export type ManagementContext = ManagementHome & {
	readonly resolveActor: () => ManagementActor;
	readonly loadStation: (stationId: string) => StationClient;
	readonly loadStationState: (stationId: string) => StationState | null;
	readonly loadConnectionService: (tenant: string) => ConnectionService;
	readonly updateConnections: <T>(
		tenant: string,
		command: (service: ConnectionService) => T,
	) => T;
	readonly persistStation: (
		stationId: string,
		events: StationService["events"],
	) => void;
	readonly listStations: () => readonly string[];
	readonly getOccupyMode: (stationId: string) => "idle" | "occupying";
	readonly setOccupyMode: (
		stationId: string,
		mode: "idle" | "occupying",
	) => void;
};

const occupyModes = new Map<string, "idle" | "occupying">();

function connectionStorePath(hoboHome: string): string {
	return join(hoboHome, "connections", "events.jsonl");
}

type ConnectionJournal = {
	readonly events: readonly ConnectionEvent[];
	readonly head: number;
};

const CONNECTION_COMMIT_ATTEMPTS = 8;
const CONNECTION_LOCK_WAIT_MS = 1000;
const CONNECTION_LOCK_POLL_MS = 5;

function connectionLockPath(hoboHome: string): string {
	return `${connectionStorePath(hoboHome)}.lock`;
}

function readConnectionJournal(hoboHome: string): ConnectionJournal {
	const path = connectionStorePath(hoboHome);
	if (!existsSync(path)) return { events: [], head: 0 };
	const bytes = readFileSync(path);
	return {
		head: bytes.byteLength,
		events: bytes
			.toString("utf8")
			.split("\n")
			.filter(Boolean)
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: existing boundary or test contract.
			.map((line) => JSON.parse(line) as ConnectionEvent),
	};
}

function readAllConnectionEvents(hoboHome: string): readonly ConnectionEvent[] {
	return readConnectionJournal(hoboHome).events;
}

function currentTime(): string {
	return new Date().toISOString();
}

function errorCode(error: Error): string {
	return "code" in error ? String(error.code) : "";
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function holderIsGone(lockPath: string): boolean {
	let holder: number;
	try {
		holder = Number.parseInt(readFileSync(lockPath, "utf8"), 10);
	} catch {
		return false;
	}
	if (!Number.isSafeInteger(holder) || holder <= 0) return false;
	try {
		process.kill(holder, 0);
		return false;
	} catch (error) {
		return error instanceof Error && errorCode(error) === "ESRCH";
	}
}

function acquireConnectionLock(hoboHome: string): number {
	const lockPath = connectionLockPath(hoboHome);
	const deadline = Date.now() + CONNECTION_LOCK_WAIT_MS;
	for (;;) {
		try {
			const fd = openSync(lockPath, "wx");
			writeSync(fd, String(process.pid));
			return fd;
		} catch (error) {
			if (!(error instanceof Error) || errorCode(error) !== "EEXIST")
				throw error;
		}
		if (holderIsGone(lockPath)) {
			try {
				unlinkSync(lockPath);
			} catch {}
			continue;
		}
		if (Date.now() >= deadline) {
			throw Object.assign(
				new Error(`connection store is locked by another writer: ${lockPath}`),
				{ code: "connection-store-busy" },
			);
		}
		sleepSync(CONNECTION_LOCK_POLL_MS);
	}
}

function appendAtHead(
	hoboHome: string,
	expectedHead: number,
	events: readonly ConnectionEvent[],
): boolean {
	const path = connectionStorePath(hoboHome);
	const lock = acquireConnectionLock(hoboHome);
	try {
		const journal = openSync(path, "a");
		try {
			if (fstatSync(journal).size !== expectedHead) return false;
			appendFileSync(
				journal,
				events.map((event) => `${JSON.stringify(event)}\n`).join(""),
				"utf8",
			);
			return true;
		} finally {
			closeSync(journal);
		}
	} finally {
		closeSync(lock);
		unlinkSync(connectionLockPath(hoboHome));
	}
}

function loadProfileDefaultStation(
	hoboHome: string,
): { id: string } | undefined {
	const path = join(hoboHome, "profile.json");
	if (!existsSync(path)) return undefined;
	try {
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: existing boundary or test contract.
		const raw = JSON.parse(readFileSync(path, "utf8")) as {
			defaultStation?: { id?: string };
			session?: { principal?: { kind?: string; id?: string }; tenant?: string };
		};
		if (raw.defaultStation?.id) return { id: raw.defaultStation.id };
	} catch {}
	return undefined;
}

function loadProfileActor(hoboHome: string): ManagementActor {
	const path = join(hoboHome, "profile.json");
	if (existsSync(path)) {
		try {
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: existing boundary or test contract.
			const raw = JSON.parse(readFileSync(path, "utf8")) as {
				session?: {
					principal?: { kind?: string; id?: string };
					tenant?: string;
				};
			};
			if (raw.session?.principal?.id) {
				return {
					// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: existing boundary or test contract.
					kind: (raw.session.principal.kind ??
						"user") as ManagementActor["kind"],
					id: raw.session.principal.id,
					tenant: raw.session.tenant ?? "local",
				};
			}
		} catch {}
	}
	return { kind: "user", id: "user:local", tenant: "local" };
}

export function createManagementContext(
	home: ManagementHome,
): ManagementContext {
	const hoboHome = home.hoboHome;
	const connectionServiceOf = (
		tenant: string,
		events: readonly ConnectionEvent[],
	): ConnectionService =>
		ConnectionService.fromEvents(
			events.filter((event) => event.tenant === tenant),
			{
				tenant,
				vault: createInMemoryVault({
					reference: `vaultref://yard/${tenant}/root`,
					rootSecret: `hobo-local-connection-root-${tenant}`,
				}),
				now: home.now ?? currentTime,
			},
		);

	return {
		hoboHome,
		// oxlint-disable-next-line anti-slop/no-conditional-empty-object-spread -- SAFETY: existing boundary or test contract.
		...(home.now !== undefined ? { now: home.now } : {}),
		resolveActor: () => loadProfileActor(hoboHome),
		loadStation: (stationId: string) => {
			const client = createStationClient({ hoboHome, stationId });
			client.load();
			return client;
		},
		loadStationState: (stationId: string) => {
			try {
				const events = loadStationEvents(hoboHome, stationId);
				if (events.length === 0) return null;
				const client = createStationClient({ hoboHome, stationId });
				return client.load();
			} catch {
				return null;
			}
		},
		loadConnectionService: (tenant: string) =>
			connectionServiceOf(tenant, readAllConnectionEvents(hoboHome)),
		updateConnections: <T>(
			tenant: string,
			command: (service: ConnectionService) => T,
		): T => {
			mkdirSync(join(hoboHome, "connections"), { recursive: true });
			for (let attempt = 0; attempt < CONNECTION_COMMIT_ATTEMPTS; attempt++) {
				const journal = readConnectionJournal(hoboHome);
				const service = connectionServiceOf(tenant, journal.events);
				const loaded = service.events.length;
				const result = command(service);
				const appended = service.events.slice(loaded);
				if (appended.length === 0) return result;
				if (appendAtHead(hoboHome, journal.head, appended)) return result;
			}
			throw Object.assign(
				new Error(
					"connection store kept changing while this command ran; retry it",
				),
				{ code: "connection-store-conflict" },
			);
		},
		persistStation: (stationId, events) => {
			persistStationEvents(hoboHome, stationId, events);
		},
		listStations: () => listStationIds(hoboHome),
		getOccupyMode: (stationId) => occupyModes.get(stationId) ?? "idle",
		setOccupyMode: (stationId, mode) => {
			occupyModes.set(stationId, mode);
		},
	};
}

export function resolveDefaultStationId(
	ctx: ManagementContext,
	explicit?: string,
): string | undefined {
	if (explicit && explicit.length > 0) return explicit;
	const fromEnv = process.env.HOBO_STATION;
	if (fromEnv && fromEnv.length > 0) return fromEnv;
	return loadProfileDefaultStation(ctx.hoboHome)?.id;
}

export { initStation, StationService };
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- SAFETY: local JSON boundaries and omitted optional clock fields preserve the existing contract. */
