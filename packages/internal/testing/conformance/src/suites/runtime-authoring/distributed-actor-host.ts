import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { ActorProcess } from "../../actor-process.js";

export interface DistributedActorDeployment {
	readonly leaseTtlMs: number;
	readonly recoveryMs: number;
	startProcess(): Promise<ActorProcess>;
	stop(): Promise<void>;
}

export interface DistributedActorHostSuiteOptions<
	Deployment extends DistributedActorDeployment,
> {
	readonly timeoutMs: number;
	readonly crashBackend?: (deployment: Deployment) => Promise<void>;
}

interface AcknowledgedWrites {
	readonly eventIds: readonly string[];
	readonly acknowledged: number;
}

const CONTENDED_KEYS = 20;
const BURST = 400;
const ACKNOWLEDGED_BEFORE_CRASH = [1, 7, 40];
const HELD = /conflict|lease_held/i;
const STALE = /stale|expired/i;

const actorKey = (name: string) => `${name}-${randomUUID()}`;

async function crashDuringBurst(
	writer: ActorProcess,
	key: string,
	acknowledgedBeforeCrash: number,
	crash: () => Promise<void>,
): Promise<AcknowledgedWrites> {
	const eventIds = Array.from({ length: BURST }, () => randomUUID());
	let acknowledged = 0;
	let reachCrashPoint = () => {};
	const crashPoint = new Promise<void>((resolve) => {
		reachCrashPoint = resolve;
	});
	const writes = Promise.allSettled(
		eventIds.map(async (eventId, index) => {
			const revision = await writer.append(key, eventId, index);
			expect(revision).toBe(index + 1);
			acknowledged = revision;
			if (revision === acknowledgedBeforeCrash) reachCrashPoint();
		}),
	);
	await Promise.race([crashPoint, writes]);
	expect(acknowledged).toBeGreaterThanOrEqual(acknowledgedBeforeCrash);
	await crash();
	const outcomes = await writes;
	expect(outcomes.some(({ status }) => status === "rejected")).toBe(true);
	return { eventIds, acknowledged };
}

export function distributedActorHostSuite<
	Deployment extends DistributedActorDeployment,
>(
	open: () => Promise<Deployment>,
	{ timeoutMs, crashBackend }: DistributedActorHostSuiteOptions<Deployment>,
): void {
	let deployment: Deployment;
	const processes: ActorProcess[] = [];
	const start = async () => {
		const started = await deployment.startProcess();
		processes.push(started);
		return started;
	};
	const acquireOnceFree = async (
		process: ActorProcess,
		key: string,
		holderId: string,
	): Promise<bigint> => {
		const deadline = Date.now() + deployment.leaseTtlMs + deployment.recoveryMs;
		for (;;) {
			try {
				return await process.acquire(key, holderId);
			} catch (error) {
				if (Date.now() >= deadline) throw error;
				await delay(50);
			}
		}
	};
	const expectRecovery = async (
		key: string,
		grantedAfter: number,
		fence: bigint,
		{ eventIds, acknowledged }: AcknowledgedWrites,
	) => {
		const successor = await start();
		expect(await acquireOnceFree(successor, key, "successor")).toBe(fence + 1n);
		expect(Date.now() - grantedAfter).toBeGreaterThanOrEqual(
			deployment.leaseTtlMs,
		);
		const recovered = await successor.read(key);
		expect(recovered.length).toBeGreaterThanOrEqual(acknowledged);
		expect(recovered).toEqual(eventIds.slice(0, recovered.length));
		expect(await successor.append(key, "after-crash", recovered.length)).toBe(
			recovered.length + 1,
		);
		expect(await successor.read(key)).toEqual([...recovered, "after-crash"]);
	};

	beforeAll(async () => {
		deployment = await open();
	}, timeoutMs);
	afterEach(async () => {
		await Promise.all(processes.splice(0).map((process) => process.kill()));
	});
	afterAll(() => deployment?.stop(), timeoutMs);

	it("grants a contended lease to exactly one process", {
		timeout: timeoutMs,
	}, async () => {
		const [first, second] = await Promise.all([start(), start()]);
		await Promise.all(
			Array.from({ length: CONTENDED_KEYS }, async () => {
				const key = actorKey("contended");
				const grants = await Promise.allSettled([
					first.acquire(key, "first"),
					second.acquire(key, "second"),
				]);
				const refused = grants.filter((grant) => grant.status === "rejected");
				expect(refused).toHaveLength(1);
				expect(String(refused[0]?.reason)).toMatch(HELD);
				const [winner, loser] =
					grants[0].status === "fulfilled" ? [first, second] : [second, first];
				expect(await winner.append(key, "won", 0)).toBe(1);
				await expect(loser.append(key, "lost", 1)).rejects.toThrow(STALE);
				expect(await loser.read(key)).toEqual(["won"]);
			}),
		);
	});

	it("moves an expired lease to another process and fences the first", {
		timeout: timeoutMs,
	}, async () => {
		const [first, second] = await Promise.all([start(), start()]);
		const key = actorKey("expired");
		const requestedAt = Date.now();
		const fence = await first.acquire(key, "first");
		await first.append(key, "before", 0);
		await expect(second.acquire(key, "second")).rejects.toThrow(HELD);

		expect(await acquireOnceFree(second, key, "second")).toBe(fence + 1n);
		expect(Date.now() - requestedAt).toBeGreaterThanOrEqual(
			deployment.leaseTtlMs,
		);
		await expect(first.append(key, "late", 1)).rejects.toThrow(STALE);
		expect(await second.append(key, "after", 1)).toBe(2);
		expect(await first.read(key)).toEqual(["before", "after"]);

		await second.release(key);
		expect(await first.acquire(key, "first")).toBe(fence + 2n);
	});

	it.each(ACKNOWLEDGED_BEFORE_CRASH)(
		"keeps every acknowledged event when the host is killed after %i writes",
		{ timeout: timeoutMs },
		async (writes) => {
			const writer = await start();
			const key = actorKey("host-killed");
			const requestedAt = Date.now();
			const fence = await acquireOnceFree(writer, key, "writer");
			const written = await crashDuringBurst(writer, key, writes, () =>
				writer.kill(),
			);
			await expectRecovery(key, requestedAt, fence, written);
		},
	);

	if (crashBackend === undefined) return;
	it("keeps events, the lease and its fence when the backend is killed mid-write", {
		timeout: timeoutMs,
	}, async () => {
		const writer = await start();
		const key = actorKey("backend-killed");
		const requestedAt = Date.now();
		const fence = await acquireOnceFree(writer, key, "writer");
		const written = await crashDuringBurst(writer, key, 7, () =>
			crashBackend(deployment),
		);
		await expectRecovery(key, requestedAt, fence, written);
		await expect(writer.append(key, "late", BURST)).rejects.toThrow(STALE);
	});
}
