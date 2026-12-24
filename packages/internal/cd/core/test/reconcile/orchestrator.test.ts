/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: test fixtures brand ids minted by the fake journal, build partial generated records, and read controlled JSON fixtures at the test boundary. */
// Orchestrator realizer (adapters/orchestrator.ts): only changed nodes
// reconcile, rollback re-applies the predecessor (C4), attestation fails
// closed (C3), departure keeps, crash resume is idempotent, fencing holds.
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type IacProgram,
	type IacProvider,
} from "@hobo/control-plane";
import type {
	ActorLease,
	ActorLeaseHost,
	EventEnvelope,
	FenceToken,
} from "@hobo/core";
import { createFixtureHostAttestor } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";
import { ReconcileStatus, SetOrigin } from "../../src/_generated/cd_pb.js";
import {
	createOrchestratorRealizer,
	diffGraph,
	ORCHESTRATOR_LEDGER,
} from "../../src/adapters/orchestrator.js";
import type { RealizeInput } from "../../src/ports.js";
import { withRemoteHeads } from "../journal.js";
import {
	asCamp,
	asReconciler,
	createClock,
	createFakeStore,
	ctxAt,
	resolvedFor,
	setFor,
} from "./fakes.js";

const CAMP = asCamp("camp-graph");

function countingIac() {
	const calls: string[] = [];
	const programs: IacProgram[] = [];
	const drift = new Set<string>();
	const iac: IacProvider = {
		id: "fake-iac",
		async preview(program: IacProgram) {
			return { summary: `preview ${program.resourceId}`, changes: 1 };
		},
		async apply(program: IacProgram) {
			calls.push(`apply:${program.resourceId}`);
			programs.push(structuredClone(program));
			return { endpoint: `https://${program.resourceId}.example` };
		},
		async destroy(program: IacProgram) {
			calls.push(`destroy:${program.resourceId}`);
		},
		async refresh(program: IacProgram) {
			return { drift: drift.has(program.resourceId), observed: {} };
		},
	};
	return { iac, calls, programs, drift };
}

function actorHost(): ActorLeaseHost {
	const held = new Map<string, { holderId: string; fence: bigint }>();
	return {
		acquire(key, request): ActorLease {
			const current = held.get(key);
			if (current) throw new Error(`lease conflict on ${key}`);
			const fence = 1n;
			held.set(key, { holderId: request.holderId, fence });
			return {
				key,
				holderId: request.holderId,
				fenceToken: fence,
				expiresAt: new Date(0).toISOString(),
				release: () => held.delete(key),
			};
		},
	};
}

function harness(
	opts: {
		badAttestor?: boolean;
		throwAttestor?: boolean;
		remoteHeads?: boolean;
	} = {},
) {
	const clock = createClock();
	const store = createFakeStore(clock);
	const { iac, calls, programs, drift } = countingIac();
	const attestor = createFixtureHostAttestor({ hostId: "host-a" });
	const realizer = createOrchestratorRealizer({
		store: opts.remoteHeads ? withRemoteHeads(store) : store,
		tenant: "acme",
		actorHost: actorHost(),
		executor: createInProcessExecutor({ iac }),
		broker: createInProcessCredentialBroker(),
		attestor: opts.throwAttestor
			? {
					createDocument: () => {
						throw new Error("synthetic-private-provider.invalid");
					},
					publicKeys: attestor.publicKeys,
				}
			: opts.badAttestor
				? { createDocument: attestor.createDocument, publicKeys: () => [] }
				: attestor,
		hostId: "host-a",
		refresh: iac,
		now: clock.now,
	});
	const input = (
		resources: Parameters<typeof resolvedFor>[1],
		n: number,
		extra: Partial<RealizeInput> & { keep?: readonly string[] } = {},
		origin = SetOrigin.PROMOTION,
	): RealizeInput => {
		const resolved = resolvedFor(CAMP, resources);
		return {
			campId: CAMP,
			desired: setFor(CAMP, resolved, n, origin),
			resolved,
			reconcilerId: asReconciler("r1"),
			fence: 1n as FenceToken,
			signal: new AbortController().signal,
			...extra,
		};
	};
	return {
		clock,
		store,
		realizer,
		iac,
		calls,
		programs,
		drift,
		input,
		ctx: ctxAt(clock),
	};
}

const API_V1 = { name: "api", port: "compute", version: "1", deps: ["db"] };
const DB_V1 = { name: "db", port: "database", version: "1" };

describe("a host that loses its lease in the middle of a change", () => {
	const V = (version: string) => [
		{ ...DB_V1, version },
		{ ...API_V1, version },
	];

	function twoHosts() {
		const h = harness();
		const writes: string[] = [];
		const destroyed: string[] = [];
		let during: (() => Promise<void>) | undefined;
		const host = (
			name: string,
			store: Parameters<
				typeof createOrchestratorRealizer
			>[0]["store"] = h.store,
		) => {
			const iac: IacProvider = {
				...h.iac,
				async apply(program) {
					const version = program.resource?.realizationParameters?.version;
					writes.push(`${name} apply ${program.resourceId} ${version}`);
					await during?.();
					return {};
				},
				async destroy(program) {
					writes.push(`${name} destroy ${program.resourceId}`);
					destroyed.push(
						`${program.resourceId} ${program.deploymentId.split(".").at(-1)}`,
					);
					await during?.();
				},
			};
			return createOrchestratorRealizer({
				store,
				tenant: "acme",
				actorHost: actorHost(),
				executor: createInProcessExecutor({ iac }),
				broker: createInProcessCredentialBroker(),
				attestor: createFixtureHostAttestor({ hostId: name }),
				hostId: name,
				now: h.clock.now,
			});
		};
		return {
			...h,
			writes,
			destroyed,
			host,
			old: host("old"),
			next: host("next"),
			onWrite(hook: typeof during) {
				during = hook;
			},
		};
	}

	it("writes no further resource once its signal aborts", async () => {
		const h = twoHosts();
		const lost = new AbortController();
		h.onWrite(async () => lost.abort());
		const stopped = await h.old.converge(
			h.input(V("1"), 1, { signal: lost.signal }),
			h.ctx,
		);
		expect(h.writes).toEqual(["old apply db 1"]);
		expect(stopped.reasons.map((r) => r.code)).toEqual(["reconcile-cancelled"]);
		const resumed = await h.next.converge(
			h.input(V("1"), 1, { fence: 2n as FenceToken }),
			h.ctx,
		);
		expect(resumed.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.writes).toEqual(["old apply db 1", "next apply api 1"]);
	});

	it("writes no further resource after another host has taken over, without a signal", async () => {
		const h = twoHosts();
		h.onWrite(async () => {
			h.onWrite(undefined);
			await h.next.converge(
				h.input(V("2"), 2, { fence: 2n as FenceToken }),
				h.ctx,
			);
		});
		const stopped = await h.old.converge(h.input(V("1"), 1), h.ctx);
		expect(h.writes).toEqual([
			"old apply db 1",
			"next apply db 2",
			"next apply api 2",
		]);
		expect(stopped.reasons.map((r) => r.code)).toEqual(["stale-fence"]);
	});

	it("writes no further resource while another host is still taking over", async () => {
		const h = twoHosts();
		let oldStopped!: () => void;
		const stopped = new Promise<void>((resolve) => {
			oldStopped = resolve;
		});
		let taking: ReturnType<typeof h.next.converge> | undefined;
		h.onWrite(async () => {
			await new Promise<void>((claimed) => {
				h.onWrite(() => {
					claimed();
					return stopped;
				});
				taking = h.next.converge(
					h.input(V("2"), 2, { fence: 2n as FenceToken }),
					h.ctx,
				);
			});
		});
		const result = await h.old.converge(h.input(V("1"), 1), h.ctx);
		expect(h.writes).toEqual(["old apply db 1", "next apply db 2"]);
		expect(result.reasons.map((r) => r.code)).toEqual(["stale-fence"]);
		oldStopped();
		expect((await taking)?.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.writes.at(-1)).toBe("next apply api 2");
	});

	it("a rollback restores what an interrupted change already wrote", async () => {
		const h = twoHosts();
		await h.old.converge(h.input(V("1"), 1), h.ctx);
		const lost = new AbortController();
		h.onWrite(async () => lost.abort());
		await h.old.converge(h.input(V("2"), 2, { signal: lost.signal }), h.ctx);
		h.onWrite(undefined);
		h.writes.length = 0;
		const back = h.input(V("1"), 3, {}, SetOrigin.ROLLBACK);
		expect((await h.next.observe(back, h.ctx)).status).toBe(
			ReconcileStatus.CONVERGING,
		);
		expect((await h.next.converge(back, h.ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
		expect(h.writes).toEqual(["next apply db 1"]);
	});

	const next = { fence: 2n as FenceToken };
	const CACHE = {
		name: "cache",
		port: "database",
		version: "1",
		deps: ["db"],
	};

	const QUEUE = { ...CACHE, name: "queue", deps: ["cache"] };

	async function interruptedChange(
		h: ReturnType<typeof twoHosts>,
		resources: Parameters<typeof h.input>[0],
	) {
		await h.old.converge(h.input(V("1"), 1), h.ctx);
		const lost = new AbortController();
		h.onWrite(async () => lost.abort());
		await h.old.converge(h.input(resources, 2, { signal: lost.signal }), h.ctx);
		h.onWrite(undefined);
		expect(h.writes.at(-1)).toMatch(/^old apply (cache|db)/);
		h.writes.length = 0;
	}

	it("a rollback removes a resource that an interrupted change created", async () => {
		const h = twoHosts();
		await interruptedChange(h, [...V("1"), CACHE, QUEUE]);
		const back = h.input(V("1"), 3, next, SetOrigin.ROLLBACK);
		expect((await h.next.observe(back, h.ctx)).status).toBe(
			ReconcileStatus.CONVERGING,
		);
		expect((await h.next.converge(back, h.ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
		expect(h.writes).toEqual(["next destroy cache"]);
	});

	it("a rollback removes a resource that an operator confirmed as applied", async () => {
		const h = twoHosts();
		await h.old.converge(h.input(V("1"), 1), h.ctx);
		h.onWrite(async () => {
			throw new Error("synthetic-private-provider.invalid");
		});
		const changed = h.input([...V("1"), CACHE], 2);
		await h.old.converge(changed, h.ctx);
		h.onWrite(undefined);
		h.writes.length = 0;
		const stream = `deployment:cd.${CAMP}.${changed.desired.setId}`;
		const recorded: EventEnvelope[] = [];
		for await (const event of h.store.read(stream)) recorded.push(event);
		await h.store.append(
			stream,
			[
				{
					type: "resource.Reconciled",
					data: {
						deploymentId: `cd.${CAMP}.${changed.desired.setId}`,
						resourceId: "cache",
						outcome: "applied",
					},
				},
			],
			{
				expectedSeq: recorded.at(-1)?.seq ?? 0,
				actor: { kind: "user", id: "operator" },
				tenant: "acme",
			},
		);
		const back = h.input(V("1"), 3, next, SetOrigin.ROLLBACK);
		expect((await h.next.observe(back, h.ctx)).resources).toContainEqual(
			expect.objectContaining({ resource: "cache" }),
		);
	});

	it("resumes a change on a store that answers stream heads remotely", async () => {
		const h = twoHosts();
		const input = h.input(V("1"), 1);
		const deploymentId = `cd.${CAMP}.${input.desired.setId}`;
		await h.store.append(
			`deployment:${deploymentId}`,
			[{ type: "deployment.Held", data: { deploymentId } }],
			{
				expectedSeq: 0,
				actor: { kind: "service", id: "cd-reconciler:r1" },
				tenant: "acme",
				fenceToken: 1n,
			},
		);
		const remote = h.host("remote", withRemoteHeads(h.store));
		const result = await remote.converge(input, h.ctx);
		expect(result.reasons).toEqual([]);
		expect(h.writes).toEqual(["remote apply db 1", "remote apply api 1"]);
	});

	it("a departure keeps a resource that an interrupted change created until it has been observed", async () => {
		const h = twoHosts();
		await interruptedChange(h, [...V("1"), CACHE, QUEUE]);
		const leaving = h.input([], 3, next, SetOrigin.DEPARTURE);
		const first = await h.next.converge(leaving, h.ctx);
		expect(h.writes).toEqual(["next destroy api", "next destroy db"]);
		expect(first.status).toBe(ReconcileStatus.CONVERGING);
		expect(first.resources.map((r) => r.resource)).toEqual(["cache"]);
		const kept = { ...leaving, keep: ["cache"] };
		expect((await h.next.converge(kept, h.ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
		expect(h.writes).toHaveLength(2);
	});

	it("removes the deployment that an interrupted change wrote, not the one before it", async () => {
		const h = twoHosts();
		await interruptedChange(h, V("2"));
		const interrupted = h.destroyed.length;
		await h.next.converge(h.input([], 3, next), h.ctx);
		expect(h.destroyed.slice(interrupted)).toEqual([
			`api ${h.input(V("1"), 1).desired.setId}`,
			`db ${h.input(V("2"), 2).desired.setId}`,
		]);
	});

	it("a rollback converges after a change whose new resource was never created", async () => {
		const h = twoHosts();
		await h.old.converge(h.input(V("1"), 1), h.ctx);
		h.onWrite(async () => {
			throw new Error("synthetic-private-provider.invalid");
		});
		await h.old.converge(h.input([...V("1"), CACHE], 2), h.ctx);
		h.onWrite(undefined);
		h.writes.length = 0;
		const back = h.input(V("1"), 3, next, SetOrigin.ROLLBACK);
		expect((await h.next.converge(back, h.ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
		expect(h.writes).toEqual([]);
	});

	it("removes a resource before the new dependency that an interrupted change gave it", async () => {
		const h = twoHosts();
		await h.old.converge(h.input(V("1"), 1), h.ctx);
		h.store.beforeAppend = (_, events) => {
			if (events[0]?.type === ORCHESTRATOR_LEDGER.realized)
				throw new Error("synthetic-private-store.invalid");
		};
		const api = { ...API_V1, version: "2", deps: ["db", "cache"] };
		await expect(
			h.old.converge(
				h.input([{ ...DB_V1, version: "2" }, CACHE, api], 2),
				h.ctx,
			),
		).rejects.toThrow();
		h.store.beforeAppend = undefined;
		h.writes.length = 0;
		await h.next.converge(h.input([], 3, next), h.ctx);
		expect(h.writes[0]).toBe("next destroy api");
		expect(h.writes).toHaveLength(3);
	});

	it("resumes after the ledger could not be read during a change", async () => {
		const h = twoHosts();
		const read = h.store.read.bind(h.store);
		let failing = false;
		h.store.beforeAppend = (_, events) => {
			if (events[0]?.type === "resource.Provisioning") failing = true;
		};
		h.store.read = (stream, from) => {
			if (failing && stream === ORCHESTRATOR_LEDGER.stream(CAMP))
				throw new Error("synthetic-private-store.invalid");
			return read(stream, from);
		};
		const result = await h.old.converge(h.input(V("1"), 1), h.ctx);
		expect(result.reasons.map((r) => r.code)).toEqual(["store-unavailable"]);
		expect(h.writes).toEqual([]);
		h.store.beforeAppend = undefined;
		failing = false;
		const resumed = await h.next.converge(h.input(V("1"), 1, next), h.ctx);
		expect(resumed.status).toBe(ReconcileStatus.CONVERGED);
	});

	it("claims again when the previous host's claim lands first", async () => {
		const h = twoHosts();
		let raced = false;
		h.store.beforeAppend = async (stream, events) => {
			if (raced || events[0]?.type !== ORCHESTRATOR_LEDGER.claimed) return;
			raced = true;
			await h.store.append(stream, [...events], {
				expectedSeq: 0,
				actor: { kind: "service", id: "old" },
				tenant: "acme",
				fenceToken: 1n,
			});
		};
		const result = await h.next.converge(h.input(V("1"), 1, next), h.ctx);
		expect(raced).toBe(true);
		expect(result.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.writes).toEqual(["next apply db 1", "next apply api 1"]);
	});

	it("stops a host whose claimed change has not started when the new Set needs no change", async () => {
		const h = twoHosts();
		await h.old.converge(h.input(V("1"), 1), h.ctx);
		h.writes.length = 0;
		const back = h.input(V("1"), 3, next, SetOrigin.ROLLBACK);
		let taken = false;
		h.store.beforeAppend = async (_, events) => {
			if (taken || events[0]?.type === ORCHESTRATOR_LEDGER.claimed) return;
			taken = true;
			expect((await h.next.observe(back, h.ctx)).status).toBe(
				ReconcileStatus.CONVERGING,
			);
			expect((await h.next.converge(back, h.ctx)).status).toBe(
				ReconcileStatus.CONVERGED,
			);
		};
		const stopped = await h.old.converge(h.input(V("2"), 2), h.ctx);
		expect(stopped.reasons.map((r) => r.code)).toEqual(["stale-fence"]);
		expect(h.writes).toEqual([]);
		await h.next.converge(h.input(V("2"), 2, next), h.ctx);
		expect(h.writes).toEqual(["next apply db 2", "next apply api 2"]);
	});

	it("reports a ledger that cannot be claimed without naming the new Set", async () => {
		const h = twoHosts();
		h.store.beforeAppend = () => {
			throw new Error("synthetic-private-store.invalid");
		};
		const result = await h.old.converge(h.input(V("1"), 1), h.ctx);
		expect(result.reasons.map((r) => r.code)).toEqual(["store-unavailable"]);
		expect(result.setId).toBe("");
		expect(h.writes).toEqual([]);
	});

	it("removes no further resource after another host has taken over", async () => {
		const h = twoHosts();
		await h.old.converge(h.input(V("1"), 1), h.ctx);
		h.writes.length = 0;
		h.onWrite(async () => {
			h.onWrite(undefined);
			await h.next.converge(
				h.input(V("1"), 3, { fence: 2n as FenceToken }),
				h.ctx,
			);
		});
		const stopped = await h.old.converge(h.input([], 2), h.ctx);
		expect(h.writes).toEqual(["old destroy api", "next apply api 1"]);
		expect(stopped.reasons.map((r) => r.code)).toEqual(["stale-fence"]);
	});
});

describe("createOrchestratorRealizer", () => {
	it("only changed nodes reconcile", async () => {
		const h = harness();
		const first = await h.realizer.converge(h.input([DB_V1, API_V1], 1), h.ctx);
		expect(first.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.calls.sort()).toEqual(["apply:api", "apply:db"]);
		h.calls.length = 0;
		const second = await h.realizer.converge(
			h.input([DB_V1, { ...API_V1, version: "2" }], 2),
			h.ctx,
		);
		expect(second.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.calls).toEqual(["apply:api"]);
		expect(second.setId).toBe(
			h.input([DB_V1, { ...API_V1, version: "2" }], 2).desired.setId,
		);
	});

	it("removes a resource that was updated while its dependency was unchanged", async () => {
		const h = harness();
		await h.realizer.converge(h.input([DB_V1, API_V1], 1), h.ctx);
		await h.realizer.converge(
			h.input([DB_V1, { ...API_V1, version: "2" }], 2),
			h.ctx,
		);
		h.calls.length = 0;
		const removed = await h.realizer.converge(h.input([DB_V1], 3), h.ctx);
		expect(removed.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.calls).toEqual(["destroy:api"]);
	});

	it("sends the full resource specification when an unchanged dependency is skipped", async () => {
		const h = harness();
		await h.realizer.converge(h.input([DB_V1, API_V1], 1), h.ctx);
		h.programs.length = 0;
		const result = await h.realizer.converge(
			h.input([DB_V1, { ...API_V1, version: "2" }], 2),
			h.ctx,
		);
		expect(result.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.programs).toHaveLength(1);
		expect(h.programs[0]?.resource?.deps).toEqual(["db"]);
		expect(h.programs[0]?.driver).toBe(h.iac.id);
	});

	it("C4: a rollback Set re-applies the predecessor's changed nodes", async () => {
		const h = harness();
		await h.realizer.converge(h.input([DB_V1, API_V1], 1), h.ctx);
		await h.realizer.converge(
			h.input([DB_V1, { ...API_V1, version: "2" }], 2),
			h.ctx,
		);
		h.calls.length = 0;
		const back = await h.realizer.converge(
			h.input([DB_V1, API_V1], 3, {}, SetOrigin.ROLLBACK),
			h.ctx,
		);
		expect(back.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.calls).toEqual(["apply:api"]);
	});

	it("C3: an unattestable apply worker blocks with a typed reason and applies nothing", async () => {
		const h = harness({ badAttestor: true });
		const obs = await h.realizer.converge(h.input([DB_V1], 1), h.ctx);
		expect(obs.status).toBe(ReconcileStatus.BLOCKED);
		expect(obs.reasons[0]?.code).toBe("attestation-refused");
		expect(h.calls).toEqual([]);
	});

	it("redacts an attestor failure from the blocked observation", async () => {
		const h = harness({ throwAttestor: true });
		const obs = await h.realizer.converge(h.input([DB_V1], 1), h.ctx);
		expect(obs.status).toBe(ReconcileStatus.BLOCKED);
		expect(obs.reasons[0]?.code).toBe("attestation-refused");
		expect(JSON.stringify(obs)).not.toContain(
			"synthetic-private-provider.invalid",
		);
	});

	it("redacts a failed provider destroy from the blocked observation", async () => {
		const h = harness();
		await h.realizer.converge(h.input([DB_V1], 1), h.ctx);
		h.iac.destroy = async () => {
			throw new Error("synthetic-private-provider.invalid");
		};
		const obs = await h.realizer.converge(h.input([], 2), h.ctx);
		expect(obs.status).toBe(ReconcileStatus.BLOCKED);
		expect(obs.reasons[0]?.code).toBe("realize-failed");
		expect(JSON.stringify(obs)).not.toContain(
			"synthetic-private-provider.invalid",
		);
	});

	it("I1: a resolved set that does not match the Set's content hash is refused", async () => {
		const h = harness();
		const input = h.input([DB_V1], 1);
		const other = resolvedFor(CAMP, [{ ...DB_V1, version: "9" }]);
		const obs = await h.realizer.converge({ ...input, resolved: other }, h.ctx);
		expect(obs.reasons[0]?.code).toBe("resolved-set-mismatch");
		expect(h.calls).toEqual([]);
	});

	it("removed nodes are destroyed; nodes the reconciler keeps on departure are not", async () => {
		const h = harness();
		await h.realizer.converge(
			h.input([DB_V1, { ...API_V1, deps: [] }], 1),
			h.ctx,
		);
		h.calls.length = 0;
		const depart = await h.realizer.converge(
			h.input([], 2, { keep: ["db"] }, SetOrigin.DEPARTURE),
			h.ctx,
		);
		expect(h.calls).toEqual(["destroy:api"]);
		expect(depart.resources.map((r) => r.resource)).toEqual(["db"]);
	});

	it("a crash between execute and the ledger write resumes without repeating the apply", async () => {
		const h = harness();
		let crash = true;
		h.store.beforeAppend = (_, events) => {
			if (crash && events[0]?.type === ORCHESTRATOR_LEDGER.realized) {
				crash = false;
				throw new Error("process crashed");
			}
		};
		await expect(
			h.realizer.converge(h.input([DB_V1], 1), h.ctx),
		).rejects.toThrow("process crashed");
		expect(h.calls).toEqual(["apply:db"]);
		const resumed = await h.realizer.converge(h.input([DB_V1], 1), h.ctx);
		expect(resumed.status).toBe(ReconcileStatus.CONVERGED);
		expect(h.calls).toEqual(["apply:db"]);
	});

	it.each([false, true])(
		"I4: a stale fence stops before mutating and cannot record realized state (remote stream heads: %s)",
		async (remoteHeads) => {
			const h = harness({ remoteHeads });
			await h.realizer.converge(
				h.input([DB_V1], 1, { fence: 2n as FenceToken }),
				h.ctx,
			);
			h.calls.length = 0;
			const stale = await h.realizer.converge(
				h.input([{ ...DB_V1, version: "2" }], 2, { fence: 1n as FenceToken }),
				h.ctx,
			);
			expect(stale.status).toBe(ReconcileStatus.BLOCKED);
			expect(stale.reasons[0]?.code).toBe("stale-fence");
			expect(h.calls).toEqual([]);
		},
	);

	it("observe reports drift from a provider refresh without mutating", async () => {
		const h = harness();
		await h.realizer.converge(h.input([DB_V1], 1), h.ctx);
		h.calls.length = 0;
		h.drift.add("db");
		const obs = await h.realizer.observe(h.input([DB_V1], 1), h.ctx);
		expect(obs.status).toBe(ReconcileStatus.DRIFTED);
		expect(obs.resources[0]?.driftKind).toBe("modified");
		expect(obs.resources[0]?.kind).toBe("database");
		expect(h.calls).toEqual([]);
	});

	it("diffGraph is pure over the ledger and the resolved set", () => {
		const resolved = resolvedFor(CAMP, [DB_V1]);
		const diff = diffGraph({ resources: {} }, resolved);
		expect(diff.changed.map((r) => r.name)).toEqual(["db"]);
		expect(diff.removed).toEqual([]);
	});
});
