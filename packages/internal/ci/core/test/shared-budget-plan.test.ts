import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type PlanAdmission,
	type PlanAdmissionReference,
	type PlanAdmissionRequest,
	parseTenantId,
	type UsageEvent,
} from "@hobo/core";
import {
	type AsyncBudgetAdmissionAuthority,
	BudgetLedgerSnapshotSchema,
	createSqliteBudgetAdmissionAuthority,
} from "@hobo/economics-broker";
import { afterEach, expect, it, vi } from "vitest";
import {
	SandboxMeasuredUsageSchema,
	SandboxPricingSchema,
} from "../src/_generated/ci_pb.js";
import {
	createCiPlanClient,
	createCiPlanEndpoint,
} from "../src/plan-endpoint.js";
import {
	ciReservationId,
	createCiAsyncSharedBudgetHooks,
} from "../src/shared-budget.js";
import { admitCiCompute } from "../src/tenant-plan.js";
import { lease, NOW, quoteLease, UNTIL } from "./support/planned-lease.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});

function planned(
	overrides: Partial<PlanAdmission> = {},
	providerLimitMicros = 100,
) {
	const directory = mkdtempSync(join(tmpdir(), "hobo-ci-plan-"));
	const sqlite = createSqliteBudgetAdmissionAuthority({
		path: join(directory, "parent.sqlite"),
		now: () => NOW,
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant",
				budgetId: "shared",
				periodId: "p1",
				policyRevision: "v1",
			},
			limitMicros: 100,
			observedAt: NOW,
			validUntil: UNTIL,
			providerAccounts: [
				{
					providerAccountId: "github:native:account",
					limitMicros: providerLimitMicros,
				},
			],
		}),
	});
	cleanup.push(
		() => rmSync(directory, { recursive: true, force: true }),
		() => sqlite.close(),
	);
	const authority = {
		persistence: sqlite.persistence,
		read: async (at) => sqlite.read(at),
		lookup: async (id) => sqlite.lookup(id),
		reserve: async (input) => sqlite.reserve(input),
		claimExecution: async (input) => sqlite.claimExecution(input),
		uncertain: async (id) => sqlite.uncertain(id),
		settle: async (id, actual, evidence) => sqlite.settle(id, actual, evidence),
		release: async (id, unused, evidence) =>
			sqlite.release(id, unused, evidence),
	} satisfies AsyncBudgetAdmissionAuthority;
	const admitted: PlanAdmissionRequest[] = [];
	const released: PlanAdmissionReference[] = [];
	const usage: UsageEvent[] = [];
	const hooks = createCiAsyncSharedBudgetHooks({
		authority,
		quoteLease,
		now: () => NOW,
		verifyFinalUsage: () => true,
		verifyUnused: () => true,
		plan: {
			metering: {
				sinkId: "memory",
				emit(event) {
					usage.push(event);
				},
			},
			admission: {
				async admit(input) {
					admitted.push(input);
					return {
						verdict: "allow",
						planId: "fixture",
						planRevision: 1,
						admission: "created",
					};
				},
				async release(reference) {
					released.push(reference);
					return true;
				},
				...overrides,
			},
		},
	});
	return { hooks, authority, sqlite, admitted, released, usage };
}

it("reserves the job's compute on the plan, then meters what it used", async () => {
	const { hooks, admitted, released, usage } = planned();
	const row = lease();
	const reference = {
		tenantId: parseTenantId("tenant"),
		admissionKey: ciReservationId(row),
	};
	await hooks.reserve(row);
	expect(admitted).toEqual([
		{
			...reference,
			at: NOW,
			usage: [{ eventType: "run.compute", unit: "second", quantity: 300 }],
			attribution: { run: "lease-a" },
		},
	]);
	await hooks.claim(row);
	expect(released).toEqual([]);
	Object.assign(row, {
		billedMinutes: 2,
		paidMicros: 24,
		usageCompletedAt: "2026-10-30T13:02:00+01:00",
	});
	await hooks.settle(row, {
		usageEvidenceRef: "native:usage",
		sourceStoppedEvidenceRef: "native:stopped",
		providerAccounts: [
			{ providerAccountId: "github:native:account", liabilityMicros: 24 },
		],
	});
	expect(usage).toEqual([
		{
			...reference,
			usageKey: reference.admissionKey,
			eventType: "run.compute",
			unit: "second",
			resource: "offer",
			quantity: 120,
			timestamp: "2026-10-30T12:02:00.000Z",
			attribution: { run: "lease-a" },
		},
	]);
	expect(released).toEqual([reference]);
});

it("meters a sandbox job by how long its guest ran and what it sent", async () => {
	const { hooks, usage } = planned();
	const row = lease();
	await hooks.reserve(row);
	await hooks.claim(row);
	Object.assign(row, {
		paidMicros: 24,
		usageCompletedAt: "2026-10-30T12:02:00Z",
		sandboxStoppedUsage: create(SandboxMeasuredUsageSchema, {
			durationMs: 61_001,
			egressBytes: 1_500_000_000,
		}),
	});
	await hooks.settle(row, {
		usageEvidenceRef: "native:usage",
		sourceStoppedEvidenceRef: "native:stopped",
		providerAccounts: [
			{ providerAccountId: "github:native:account", liabilityMicros: 24 },
		],
	});
	expect(
		usage.map(({ usageKey, unit, quantity }) => [usageKey, unit, quantity]),
	).toEqual([
		[ciReservationId(row), "second", 62],
		[`${ciReservationId(row)}:egress`, "gb", 1.5],
	]);
});

it("asks the plan for the egress a sandbox job may use", async () => {
	const admit = vi.fn(async () => ({
		verdict: "deny" as const,
		code: "plan.not-included" as const,
		reason: "no egress",
	}));
	const row = lease();
	row.sandboxPricing = create(SandboxPricingSchema, {
		maxEgressBytes: 1_900_000_000,
		networkHeadroomBytes: 100_000_000,
	});
	await admitCiCompute(
		{
			admission: { admit, release: async () => true },
			metering: { sinkId: "none", emit() {} },
		},
		{ tenantId: parseTenantId("tenant"), admissionKey: ciReservationId(row) },
		row,
		NOW,
	);
	expect(admit).toHaveBeenCalledWith(
		expect.objectContaining({
			usage: [
				{ eventType: "run.compute", unit: "second", quantity: 300 },
				{ eventType: "resource.egress", unit: "gb", quantity: 2 },
			],
		}),
	);
});

it("refuses a job over the plan limit before it reserves budget", async () => {
	const { hooks, sqlite, released } = planned({
		admit: async () => ({
			verdict: "deny",
			code: "plan.limit-exceeded",
			reason: "compute limit reached",
		}),
	});
	await expect(hooks.reserve(lease())).rejects.toMatchObject({
		code: "policy.denied",
		message: expect.stringContaining("plan.limit-exceeded"),
	});
	expect(sqlite.read(NOW).reservedMicros).toBe(0);
	expect(released).toEqual([]);
});

it("checks provider capacity before taking a metered plan hold", async () => {
	const { hooks, admitted, released } = planned({}, 10);
	await expect(hooks.reserve(lease())).rejects.toMatchObject({
		code: "provider.exhausted",
	});
	expect(admitted).toEqual([]);
	expect(released).toEqual([]);
});

it.each(["lost admission reply", "budget sequence conflict"])(
	"keeps a metered plan hold when its creator encounters a %s while a second client commits",
	async (failure) => {
		const { authority } = planned();
		const held = new Set<string>();
		const created = Promise.withResolvers<void>();
		const committing = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const client = (creator: boolean) =>
			createCiAsyncSharedBudgetHooks({
				quoteLease,
				now: () => NOW,
				authority: {
					...authority,
					async reserve(input) {
						if (creator) {
							await committing.promise;
							throw new Error("budget sequence conflict");
						}
						committing.resolve();
						await proceed.promise;
						return authority.reserve(input);
					},
				},
				plan: {
					metering: { sinkId: "memory", emit() {} },
					admission: {
						async admit({ admissionKey }) {
							const prior = held.has(admissionKey);
							expect(prior).toBe(!creator);
							held.add(admissionKey);
							if (creator) {
								created.resolve();
								if (failure === "lost admission reply") {
									await committing.promise;
									throw new Error("lost admission reply");
								}
							}
							return {
								verdict: "allow",
								planId: "fixture",
								planRevision: 1,
								admission: prior ? "existing" : "created",
							};
						},
						async release({ admissionKey }) {
							return held.delete(admissionKey);
						},
					},
				},
			});
		const first = client(true).reserve(lease());
		await Promise.race([created.promise, first]);
		const second = client(false);
		const pending = second.reserve(lease());
		try {
			await Promise.race([committing.promise, pending]);
			await expect(first).rejects.toThrow(failure);
			expect(await authority.lookup(ciReservationId(lease()))).toBeUndefined();
		} finally {
			proceed.resolve();
		}
		const reserved = await pending;
		await second.claim(lease());
		expect(held.has(reserved.reservationId)).toBe(true);
	},
);

it("checks provider capacity before it takes a remote plan hold", async () => {
	const { authority } = planned({}, 10);
	const http = vi.fn(async () => ({ status: 503, headers: {}, body: "" }));
	const hooks = createCiAsyncSharedBudgetHooks({
		authority,
		quoteLease,
		now: () => NOW,
		plan: createCiPlanClient({
			token: "synthetic-plan-token-0123456789abcdef",
			origin: "https://plans.example",
			nowMs: () => 0,
			http,
		}),
	});
	await expect(hooks.reserve(lease())).rejects.toMatchObject({
		code: "provider.exhausted",
	});
	expect(http).not.toHaveBeenCalled();
});

it.each(["lost admission reply", "budget sequence conflict"])(
	"keeps another client's in-flight plan hold after a %s",
	async (failure) => {
		const { authority } = planned();
		const held = new Set<string>();
		const token = "synthetic-plan-token-0123456789abcdef";
		const endpoint = createCiPlanEndpoint({
			token,
			onFailure: () => {},
			plan: {
				metering: { sinkId: "memory", emit() {} },
				admission: {
					async admit({ admissionKey }) {
						const prior = held.has(admissionKey);
						held.add(admissionKey);
						return {
							verdict: "allow",
							planId: "fixture",
							planRevision: 1,
							admission: prior ? "existing" : "created",
						};
					},
					async release({ admissionKey }) {
						return held.delete(admissionKey);
					},
				},
			},
		});
		const client = (loseReply: boolean) =>
			createCiPlanClient({
				token,
				origin: "https://plans.example",
				nowMs: () => 0,
				http: async ({ url, headers, body, method }) => {
					const path = new URL(url).pathname;
					const response = await endpoint({
						path,
						method,
						authorization: headers.authorization,
						body: body ?? "",
					});
					if (loseReply && path.endsWith("/admit"))
						throw new Error("reply lost");
					return {
						status: response.status,
						headers: {},
						body: response.body ?? "",
					};
				},
			});
		const waiting = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const common = { now: () => NOW, quoteLease };
		const first = createCiAsyncSharedBudgetHooks({
			...common,
			authority: {
				...authority,
				async reserve(input) {
					waiting.resolve();
					await proceed.promise;
					return authority.reserve(input);
				},
			},
			plan: client(false),
		});
		const lost = failure === "lost admission reply";
		const second = createCiAsyncSharedBudgetHooks({
			...common,
			authority: {
				...authority,
				async reserve() {
					throw new Error("budget sequence conflict");
				},
			},
			plan: client(lost),
		});
		const started = first.reserve(lease());
		await Promise.race([waiting.promise, started]);
		try {
			await expect(second.reserve(lease())).rejects.toThrow(
				lost ? "did not answer" : "sequence conflict",
			);
		} finally {
			proceed.resolve();
		}
		const reserved = await started;
		expect(held.has(reserved.reservationId)).toBe(true);
		await first.claim(lease());
	},
);

it("keeps the plan reservation when the budget hold may have committed", async () => {
	const { hooks, authority, sqlite, released } = planned();
	authority.reserve = async (input) => {
		sqlite.reserve(input);
		throw new Error("reply lost");
	};
	await expect(hooks.reserve(lease())).rejects.toThrow("reply lost");
	expect(released).toEqual([]);
});

it("meters a job only after its settlement is accepted", async () => {
	const { hooks, usage } = planned();
	const row = lease();
	await hooks.reserve(row);
	await hooks.claim(row);
	const settle = (billedMinutes: number, liabilityMicros: number) => {
		Object.assign(row, {
			billedMinutes,
			paidMicros: billedMinutes * 12,
			usageCompletedAt: "2026-10-30T12:05:00Z",
		});
		return hooks.settle(row, {
			usageEvidenceRef: "native:usage",
			sourceStoppedEvidenceRef: "native:stopped",
			providerAccounts: [
				{ providerAccountId: "github:native:account", liabilityMicros },
			],
		});
	};
	await expect(settle(5, 1)).rejects.toThrow();
	expect(usage).toEqual([]);
	await settle(2, 24);
	await settle(2, 24);
	expect(usage.map((event) => event.quantity)).toEqual([120, 120]);
	expect(new Set(usage.map((event) => event.usageKey)).size).toBe(1);
});

it("returns the plan reservation of a job cancelled before it ran", async () => {
	const { hooks, released, usage } = planned();
	const row = lease();
	await hooks.reserve(row);
	row.state = "cancelled";
	await hooks.releaseUnused(row, "cancel-journal:1");
	expect(released).toHaveLength(1);
	expect(usage).toEqual([]);
});

it("does not ask the plan again for a budget hold that already committed", async () => {
	const { hooks, admitted } = planned();
	const row = lease();
	await hooks.reserve(row);
	await hooks.reserve(row);
	expect(admitted).toHaveLength(1);
});
