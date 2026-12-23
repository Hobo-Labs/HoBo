import type { ConformanceCase, PostgresSession } from "./postgres-session.js";

const MINUTE = 60_000;
const CONNECT_DEADLINE_MS = 5 * MINUTE;
const CONNECT_POLL_MS = 5_000;
const CLEANUP_DEADLINE_MS = 30 * MINUTE;
const UNKNOWN_OUTCOME_ROUNDS = 6;
const CLEANUP_POLL_MS = 10_000;

export class LaneFailure extends Error {}

const UNEXPECTED = "unexpected failure";

export interface ManagedPostgres {
	readonly product: string;
	provision(
		name: string,
		created: (id: string) => void,
	): Promise<PostgresSession>;
	find(name: string): Promise<readonly string[]>;
	remove(id: string): Promise<void>;
}

export interface LaneDeps {
	readonly identify: (session: PostgresSession) => Promise<string>;
	readonly check: (
		session: PostgresSession,
	) => Promise<readonly ConformanceCase[]>;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
}

export interface ManagedPostgresReceipt {
	readonly schema: "hobo.managed-postgres-receipt/v1";
	readonly product: string;
	readonly run: string;
	readonly startedAt: string;
	readonly finishedAt: string;
	readonly provisioned: boolean;
	readonly serverVersion?: string;
	readonly conformance: readonly ConformanceCase[];
	readonly failure?: string;
	readonly cleanup: { readonly remaining: number; readonly failure?: string };
}

export function laneResourceName(run: string): string {
	return `hobo-live-pg-${run}`;
}

function describeFailure(error: Error): string {
	return error instanceof LaneFailure ? error.message : UNEXPECTED;
}

export async function runManagedPostgresLane(
	run: string,
	provider: ManagedPostgres,
	deps: LaneDeps,
): Promise<ManagedPostgresReceipt> {
	const name = laneResourceName(run);
	const created = new Set<string>();
	const startedAt = new Date(deps.now()).toISOString();
	let provisioned = false;
	let serverVersion: string | undefined;
	let conformance: readonly ConformanceCase[] = [];
	let failure: string | undefined;
	try {
		const session = await provider.provision(name, (id) => created.add(id));
		provisioned = true;
		serverVersion = await waitForServer(session, deps);
		conformance = await deps.check(session);
	} catch (error) {
		failure = describeFailure(error as Error);
	}
	const cleanup = await cleanUp(name, created, provider, deps);
	return {
		schema: "hobo.managed-postgres-receipt/v1",
		product: provider.product,
		run,
		startedAt,
		finishedAt: new Date(deps.now()).toISOString(),
		provisioned,
		...(serverVersion === undefined ? undefined : { serverVersion }),
		conformance,
		...(failure === undefined ? undefined : { failure }),
		cleanup,
	};
}

async function waitForServer(
	session: PostgresSession,
	{ identify, now, sleep }: LaneDeps,
): Promise<string> {
	const deadline = now() + CONNECT_DEADLINE_MS;
	for (;;) {
		try {
			return await identify(session);
		} catch {
			if (now() >= deadline)
				throw new LaneFailure(
					`the server accepted no verified TLS session in ${CONNECT_DEADLINE_MS / MINUTE} minutes`,
				);
			await sleep(CONNECT_POLL_MS);
		}
	}
}

async function cleanUp(
	name: string,
	created: ReadonlySet<string>,
	provider: ManagedPostgres,
	{ now, sleep }: LaneDeps,
): Promise<ManagedPostgresReceipt["cleanup"]> {
	const pending = new Set(created);
	const quietRounds = created.size > 0 ? 1 : UNKNOWN_OUTCOME_ROUNDS;
	const deadline = now() + CLEANUP_DEADLINE_MS;
	let quiet = 0;
	for (;;) {
		let failure: string | undefined;
		try {
			for (const id of await provider.find(name)) pending.add(id);
		} catch (error) {
			failure = describeFailure(error as Error);
		}
		for (const id of pending) {
			try {
				await provider.remove(id);
				pending.delete(id);
			} catch (error) {
				failure = describeFailure(error as Error);
			}
		}
		if (failure === undefined) {
			try {
				for (const id of await provider.find(name)) pending.add(id);
			} catch (error) {
				failure = describeFailure(error as Error);
			}
		}
		quiet = failure === undefined && pending.size === 0 ? quiet + 1 : 0;
		if (quiet === quietRounds) return { remaining: 0 };
		if (now() >= deadline)
			return {
				remaining: pending.size,
				failure: failure ?? "cleanup was not confirmed in time",
			};
		await sleep(CLEANUP_POLL_MS);
	}
}
