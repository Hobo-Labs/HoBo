import { describe, expect, it } from "vitest";
import {
	createReleaseOperations,
	type OperationEvidence,
	type OperationProvider,
	type OperationRequest,
	releaseOperationId,
} from "../../src/reconcile/release-operations.js";
import { context, digestOf } from "../builds/fakes.js";
import {
	asCamp,
	asReconciler,
	createClock,
	createJournal,
} from "../journal.js";

async function fixture() {
	const clock = createClock();
	const ctx = context(clock.now);
	const store = createJournal(clock, "reconcile");
	async function claim(holderId: string) {
		const current = await store.claimSubscription?.({
			holderId,
			partitionId: "east",
			subscriptionId: "controller",
			leaseTtlMs: 100,
		});
		if (!current) throw new Error("Lease required");
		return {
			campId: asCamp("east"),
			reconcilerId: asReconciler("cd"),
			holderId,
			fence: current.fenceToken,
			expiresAtMs: Date.parse(current.expiresAt),
		};
	}
	const lease = await claim("first");
	const request: OperationRequest = {
		plan: {
			tenant: ctx.tenant,
			planDigest: digestOf("plan"),
			generation: 9,
			expiresAt: clock.now() + 90000,
		},
		targetId: digestOf("deployment"),
		stepId: "route",
		action: "switch",
		idempotencyKey: "first-promotion",
		requestDigest: digestOf("request"),
	};
	const stats = { calls: 0, granted: true, live: lease.fence };
	const receipt = digestOf("provider revision");
	const operations = () =>
		createReleaseOperations(store, {
			tenant: ctx.tenant,
			authorize: async () => stats.granted,
			holds: async (l) => l.fence === stats.live,
		});
	const provider: OperationProvider = {
		idempotent: true,
		send: async () => {
			stats.calls++;
			return receipt;
		},
		observe: async () =>
			stats.calls
				? { status: "accepted", evidenceDigest: receipt }
				: { status: "unknown" },
	};
	return {
		store,
		ctx,
		clock,
		operations,
		provider,
		claim,
		lease,
		request,
		stats,
		receipt,
	};
}
const lost = async () => {
	throw new Error("private provider response");
};
const absent: OperationEvidence = {
	status: "absent",
	evidenceDigest: digestOf("immutable absence"),
};

describe("fenced release operations", () => {
	it("collapses 25 competing controllers to one effect and one terminal fact, even after replay", async () => {
		const { store, ctx, operations, provider, lease, request, stats, receipt } =
			await fixture();
		const id = releaseOperationId(request);
		expect(id).toBe(
			digestOf(
				"hobo.operation.v1\n" +
					JSON.stringify([
						ctx.tenant,
						request.plan.planDigest,
						request.targetId,
						"route",
						"switch",
						9,
					]),
			),
		);
		const outcomes = await Promise.all(
			Array.from({ length: 25 }, () =>
				operations().perform(request, lease, provider, ctx),
			),
		);
		expect(
			outcomes.every((out) => out.ok && out.value.operationId === id),
		).toBe(true);
		expect(
			await operations().perform(request, lease, provider, ctx),
		).toMatchObject({
			ok: true,
			value: { operationId: id, status: "accepted", evidenceDigest: receipt },
		});
		expect(stats.calls).toBe(1);
		expect(store.log.map((row) => row.event.type)).toEqual([
			"release.OperationKeyBound",
			"release.OperationIntent",
			"release.OperationAccepted",
		]);
		for (const changed of [
			{ requestDigest: digestOf("changed") },
			{ stepId: "other" },
			{ idempotencyKey: "other", requestDigest: digestOf("changed") },
		]) {
			expect(
				await operations().perform(
					{ ...request, ...changed },
					lease,
					provider,
					ctx,
				),
			).toMatchObject({ ok: false, reasons: [{ code: "CONFLICT" }] });
		}
		expect(
			(await operations().read(id, { ...ctx, tenant: "foreign" })).ok,
		).toBe(false);
	});
	it("never reissues an unconfirmed request and requires proof for human resolution", async () => {
		const { store, ctx, operations, provider, lease, request, stats, receipt } =
			await fixture();
		const offline = {
			...provider,
			send: async () => {
				stats.calls++;
				return lost();
			},
			observe: lost,
		};
		expect(
			await operations().perform(request, lease, offline, ctx),
		).toMatchObject({ value: { status: "uncertain" } });
		expect(
			await operations().perform(request, lease, offline, ctx, "retry"),
		).toMatchObject({ value: { status: "uncertain" } });
		expect(
			await operations().perform(
				request,
				lease,
				{ ...provider, idempotent: false, observe: async () => absent },
				ctx,
				"retry",
			),
		).toMatchObject({ value: { status: "uncertain" } });
		const proof: OperationEvidence = {
			status: "accepted",
			evidenceDigest: receipt,
		};
		stats.granted = false;
		expect(
			(
				await operations().perform(
					request,
					lease,
					provider,
					ctx,
					"resolve-uncertain",
					proof,
				)
			).ok,
		).toBe(false);
		stats.granted = true;
		expect(
			await operations().perform(
				request,
				lease,
				provider,
				ctx,
				"resolve-uncertain",
				proof,
			),
		).toMatchObject({ value: { status: "accepted" } });
		expect(stats.calls).toBe(1);
		expect(
			JSON.stringify(store.log.map((row) => row.event.data)),
		).not.toContain("private provider response");
	});
	it("recovers a crash before send only after verified absence and explicit idempotent retry", async () => {
		const { store, ctx, operations, provider, lease, request, stats } =
			await fixture();
		store.beforeAppend = async (_stream, events) => {
			if (events[0]?.type === "release.OperationIntent") stats.granted = false;
		};
		expect((await operations().perform(request, lease, provider, ctx)).ok).toBe(
			false,
		);
		expect(stats.calls).toBe(0);
		stats.granted = true;
		store.beforeAppend = undefined;
		expect((await operations().perform(request, lease, provider, ctx)).ok).toBe(
			true,
		);
		expect(stats.calls).toBe(0);
		expect(
			await operations().perform(
				request,
				lease,
				{ ...provider, observe: async () => absent },
				ctx,
				"retry",
			),
		).toMatchObject({ value: { status: "accepted", seq: 3 } });
		expect(stats.calls).toBe(1);
	});
	it("resumes an operation whose holder died before sending only when absence is proven", async () => {
		const f = await fixture();
		let reached = () => {};
		const sending = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const send = () => {
			reached();
			return new Promise<never>(() => {});
		};
		void f
			.operations()
			.resume(f.request, f.lease, { ...f.provider, send }, f.ctx);
		await sending;
		const proven = { ...f.provider, observe: async () => absent };
		const resume = (lease = f.lease, provider = proven) =>
			f.operations().resume(f.request, lease, provider, f.ctx);
		expect(await resume()).toMatchObject({ value: { status: "running" } });
		f.clock.advance(100);
		const second = await f.claim("second");
		f.stats.live = second.fence;
		expect(
			await resume(second, { ...proven, idempotent: false }),
		).toMatchObject({ value: { status: "uncertain" } });
		expect(await resume(second, f.provider)).toMatchObject({
			value: { status: "uncertain" },
		});
		expect(f.stats.calls).toBe(0);
		expect(await resume(second)).toMatchObject({
			value: { status: "accepted" },
		});
		expect(await resume(second)).toMatchObject({
			value: { status: "accepted" },
		});
		expect(f.stats.calls).toBe(1);
	});
	it("recovers a lost acknowledgement by provider readback after lease theft and fences the first writer", async () => {
		const {
			store,
			ctx,
			operations,
			provider,
			lease,
			request,
			stats,
			claim,
			clock,
			receipt,
		} = await fixture();
		const out = await operations().perform(
			request,
			lease,
			{
				...provider,
				send: async () => {
					stats.calls++;
					clock.advance(101);
					const second = await claim("second");
					stats.live = second.fence;
					expect(
						await operations().perform(request, second, provider, ctx),
					).toMatchObject({
						value: { status: "accepted", fence: second.fence },
					});
					return receipt;
				},
			},
			ctx,
		);
		expect(out).toMatchObject({ ok: false, reasons: [{ code: "REVOKED" }] });
		expect(
			(
				await operations().perform(
					request,
					lease,
					provider,
					ctx,
					"resolve-uncertain",
					absent,
				)
			).ok,
		).toBe(false);
		expect(stats.calls).toBe(1);
		expect(store.log.length).toBe(3);
	});
	it("replays a remote acceptance when the journal fails just before acknowledgement", async () => {
		const { store, ctx, operations, provider, lease, request, stats } =
			await fixture();
		store.beforeAppend = async (_stream, events) => {
			if (events[0]?.type === "release.OperationAccepted") await lost();
		};
		expect(
			await operations().perform(request, lease, provider, ctx),
		).toMatchObject({ ok: false, reasons: [{ code: "UNKNOWN_OUTCOME" }] });
		store.beforeAppend = undefined;
		expect(
			await operations().perform(request, lease, provider, ctx),
		).toMatchObject({ value: { status: "accepted" } });
		expect(stats.calls).toBe(1);
	});
});
