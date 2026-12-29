import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, fromJson } from "@bufbuild/protobuf";
import { parseManifest } from "@hobo/bindles";
import {
	createHostingPlanningPass,
	createHostingTransitionCoordinator,
	createHostingTransitionPlan,
	deploy,
	type GatewayDeps,
	type HostingOperationRequest,
	type HostingPlanCommitment,
	type HostingPlanningInput,
	HostingTransitionAction,
	HostingTransitionPhase,
	HostingTransitionPlanSchema,
	type HostingTransitionProvider,
	hostingAdapterContractDigest,
	hostingTransitionContracts,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	type BudgetAdmissionAuthority,
	BudgetEntitlementSchema,
	BudgetIdentitySchema,
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	createSqliteBudgetAdmissionAuthority,
	EntitlementClaimSchema,
	ProviderAccountExposureSchema,
} from "@hobo/economics-broker";
import { repoPath } from "@hobo/repo-root";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import { createHostingBudgetAuthorityBridge } from "../src/core/hosting-budget-authority.js";
import { createProductionHostingExecution } from "../src/hosting-execution.js";

const NOW = Date.parse("2026-10-29T12:00:00.000Z"),
	END = NOW + 3_600_000,
	VALID = NOW + 86_400_000;
const PLAN = `sha256:${"a".repeat(64)}`;
const cleanup: (() => void)[] = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()?.();
});
function snapshot(limitMicros = 100) {
	return create(BudgetLedgerSnapshotSchema, {
		identity: create(BudgetIdentitySchema, {
			tenantId: "tenant",
			budgetId: "hosting",
			periodId: "period",
			policyRevision: "r1",
		}),
		seq: 0,
		limitMicros,
		spentMicros: 0,
		reservedMicros: 0,
		externalCommittedMicros: 0,
		unresolvedMicros: 0,
		recoveryReserveMicros: 0,
		observedAt: new Date(NOW).toISOString(),
		validUntil: new Date(VALID).toISOString(),
		providerAccounts: [
			create(BudgetProviderAccountSchema, {
				providerAccountId: "account:host",
				limitMicros,
				spentMicros: 0,
				reservedMicros: 0,
				externalCommittedMicros: 0,
			}),
		],
	});
}
function input(
	authority: BudgetAdmissionAuthority,
	rateMicros = 60,
	now = NOW,
): HostingPlanningInput {
	const current = authority.read(new Date(now).toISOString()),
		identity = current.identity;
	if (!identity) throw new Error("identity missing");
	const budget = {
		budgetId: identity.budgetId,
		tenantId: identity.tenantId,
		scopeId: "camp:prod",
		periodId: identity.periodId,
		policyRevision: identity.policyRevision,
		ledgerSeq: current.seq,
		currency: "USD",
		periodStartMs: NOW - 1000,
		periodEndMs: VALID,
		capMicros: current.limitMicros,
		settledMicros: current.spentMicros,
		committedMicros: current.externalCommittedMicros + current.reservedMicros,
		unresolvedMicros: current.unresolvedMicros,
		recoveryReserveMicros: current.recoveryReserveMicros,
		observedAtMs: Date.parse(current.observedAt),
		validUntilMs: Date.parse(current.validUntil),
		providerAccountId: "",
	};
	return {
		budget,
		nowMs: now,
		horizonEndMs: END,
		maxObservationAgeMs: 86_400_000,
		quotes: [
			{
				id: "quote:host",
				resourceName: "app",
				definitionId: "host",
				providerId: "host",
				providerAccountId: "account:host",
				currency: "USD",
				rateMicros,
				billingUnit: "request",
				billingPeriodMs: 0,
				source: "https://example.test/terms",
				observedAtMs: NOW,
				validUntilMs: VALID,
				liabilityEndsAtMs: END,
				entitlementId: current.entitlements[0]?.bucketId ?? "",
				minimumQuantity: 0,
				roundUpQuantity: false,
			},
		],
		usages: [
			{
				resourceName: "app",
				unit: "request",
				expectedQuantity: 1,
				boundedQuantity: 1,
			},
		],
		entitlements: current.entitlements.map((row) => ({
			id: row.bucketId,
			periodId: row.periodId,
			providerAccountId: "account:host",
			currency: "USD",
			unit: row.unit,
			remainingQuantity: row.remainingUnits - row.reservedUnits,
			validUntilMs: Date.parse(row.validUntil),
			definitionIds: ["host"],
		})),
		providerBudgets: current.providerAccounts.map((account) => ({
			...budget,
			budgetId: `account:${account.providerAccountId}`,
			scopeId: account.providerAccountId,
			providerAccountId: account.providerAccountId,
			capMicros: account.limitMicros,
			settledMicros: account.spentMicros,
			committedMicros: account.externalCommittedMicros + account.reservedMicros,
			unresolvedMicros: 0,
			recoveryReserveMicros: 0,
		})),
	};
}
function proposal(evidence: HostingPlanningInput): HostingPlanCommitment {
	const pass = createHostingPlanningPass(evidence);
	pass.commit("app", {
		id: "host",
		providerId: "host",
		port: "compute",
		features: [],
		regions: [],
		specificity: 1,
		priority: 0,
		cost: { sku: "host", unit: "request", marginalPrice: "0" },
		satisfies: () => ({ kind: "full" }),
	});
	return pass.commitment();
}
function fixture(initial = snapshot()) {
	const directory = mkdtempSync(join(tmpdir(), "hosting-authority-")),
		path = join(directory, "budget.sqlite");
	const connections: ReturnType<typeof createSqliteBudgetAdmissionAuthority>[] =
		[];
	cleanup.push(() => {
		for (const connection of connections) connection.close();
		rmSync(directory, { recursive: true, force: true });
	});
	let clock = NOW;
	const open = () => {
		const connection = createSqliteBudgetAdmissionAuthority({
			path,
			snapshot: initial,
			now: () => new Date(clock).toISOString(),
		});
		connections.push(connection);
		return connection;
	};
	const authority = open();
	const bridge = (
		port: BudgetAdmissionAuthority = authority,
		overrides: Partial<
			Parameters<typeof createHostingBudgetAuthorityBridge>[0]
		> = {},
	) =>
		createHostingBudgetAuthorityBridge({
			authority: port,
			scopeId: "camp:prod",
			nowMs: () => clock,
			resolve: async () => input(port, 60, clock),
			revalidate: async () => input(port, 60, clock),
			settlement: async (request) => ({
				actualMicros: request.settledMicros,
				usageEvidenceRef: request.evidenceRef,
				sourceStoppedEvidenceRef: request.sourceStoppedEvidenceRef,
				providerAccounts: [
					create(ProviderAccountExposureSchema, {
						providerAccountId: "account:host",
						liabilityMicros: request.settledMicros,
					}),
				],
				entitlementClaims: [],
			}),
			...overrides,
		});
	return {
		authority,
		open,
		bridge,
		setClock: (value: number) => {
			clock = value;
		},
	};
}
const reserve = (
	bridge: ReturnType<typeof createHostingBudgetAuthorityBridge>,
	reservationId: string,
	commitment: HostingPlanCommitment,
) => bridge.reserve({ reservationId, planHash: PLAN, commitment });
const ref = (reservationId: string, commitment: HostingPlanCommitment) => ({
	reservationId,
	tenantId: commitment.tenantId,
	commitmentHash: commitment.commitmentHash,
});
function deploymentDeps(
	fx: ReturnType<typeof fixture>,
	port: BudgetAdmissionAuthority = fx.authority,
): GatewayDeps & { store: ReturnType<typeof createRuntimeLocalEventStore> } {
	const directory = mkdtempSync(join(tmpdir(), "hosting-deploy-"));
	const store = createRuntimeLocalEventStore({
		dataDir: directory,
		clock: createManualClock(),
	});
	cleanup.push(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const definition = {
		id: "host",
		providerId: "host",
		port: "compute",
		features: ["http"],
		regions: ["us"],
		specificity: 1,
		priority: 0,
		cost: { sku: "host", unit: "request", marginalPrice: "0" },
		satisfies: () => ({ kind: "full" as const }),
	};
	return {
		store,
		actorHost: createInMemoryActorHost(),
		registry: {
			catalogHash: "sha256:test",
			definitions: () => [definition],
			providers: () => ["host"],
		},
		hostingBudgetAuthority: fx.bridge(port),
	};
}
function deployment(deploymentId: string) {
	return {
		deploymentId,
		bindle: parseManifest({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasm", version: "1" },
			resources: {
				app: {
					type: "component.v1",
					image: "oci://example/app",
					runtime: "wasm",
					exports: ["wasi:http/incoming-handler"],
				},
			},
		}),
		config: { budgetId: "hosting", objective: "maximize-credits" },
	};
}
const actorContext = {
	tenant: "tenant",
	actor: { kind: "user", id: "operator" } as const,
};

type HostingBehaviour = {
	readonly nowMs?: () => number;
	readonly execute?: (request: HostingOperationRequest) => Promise<void>;
	readonly observe?: (
		request: HostingOperationRequest,
	) => Partial<Awaited<ReturnType<HostingTransitionProvider["observe"]>>>;
};
function hostingProvider(behaviour: HostingBehaviour = {}) {
	const actions: HostingTransitionAction[] = [];
	const provider: HostingTransitionProvider = {
		contractId: "test-hosting/v1",
		executionGuarantee: "idempotent-operation",
		effects: hostingTransitionContracts.mutate.effects,
		resilience: hostingTransitionContracts.mutate.resilience,
		execute: async (request) => {
			actions.push(request.operation.action);
			await behaviour.execute?.(request);
		},
		observe: async (request) => ({
			tenantId: request.plan.tenantId,
			transitionId: request.plan.transitionId,
			operationId: request.operation.operationId,
			operationDigest: request.operation.operationDigest,
			observedAtMs: behaviour.nowMs?.() ?? NOW,
			outcome: "applied",
			healthyBackends: 2,
			jurisdiction: "US",
			latencyMs: 20,
			capabilityDigest: "capabilities:v1",
			ready: true,
			evidenceRef: `observation:${request.operation.operationId}`,
			sourceRetired:
				request.operation.action === HostingTransitionAction.RETIRE,
			targetRetired:
				request.operation.action === HostingTransitionAction.RESTORE,
			usageFinal: request.operation.action === HostingTransitionAction.SETTLE,
			settledMicros: 40,
			sourcePlanId: request.plan.sourcePlanId,
			targetPlanId: request.plan.targetPlanId,
			...behaviour.observe?.(request),
		}),
	};
	return { provider, actions };
}
const blueprint = fromJson(
	HostingTransitionPlanSchema,
	JSON.parse(
		readFileSync(
			repoPath(
				import.meta.url,
				"packages/internal/core/control-plane/contracts/hosting-transition-fixtures/valid-plan.json",
			),
			"utf8",
		),
	),
);

describe("durable core hosting financial authority composition", () => {
	it("rejects an entitlement observed later within the current millisecond", async () => {
		const initial = snapshot();
		initial.entitlements = [
			create(BudgetEntitlementSchema, {
				kind: "allowance",
				bucketId: "credit",
				unit: "request",
				periodId: "period",
				remainingUnits: 10,
				observedAt: "2026-10-29T12:00:00.000000900Z",
				validUntil: new Date(VALID).toISOString(),
			}),
		];
		const fx = fixture(initial);
		const resolve = fx.bridge().resolve;
		if (!resolve) throw new Error("fixture bridge missing resolver");
		const request = {
			budgetId: "hosting",
			tenantId: "tenant",
			bindle: deployment("time-boundary").bindle,
			objective: "maximize-credits",
		};
		await expect(resolve(request)).rejects.toThrow(/entitlement exposure/u);
		fx.setClock(NOW + 1);
		await expect(resolve(request)).resolves.toMatchObject({
			budget: { budgetId: "hosting" },
		});
	});

	it("rejects a future snapshot even when an authority adapter returns it", async () => {
		const fx = fixture();
		const future = fx.authority.read(new Date(NOW).toISOString());
		future.observedAt = "2026-10-29T12:00:00.000000900Z";
		const port: BudgetAdmissionAuthority = {
			...fx.authority,
			read: () => future,
		};
		const resolve = fx.bridge(port).resolve;
		if (!resolve) throw new Error("fixture bridge missing resolver");
		await expect(
			resolve({
				budgetId: "hosting",
				tenantId: "tenant",
				bindle: deployment("future-snapshot").bindle,
				objective: "maximize-credits",
			}),
		).rejects.toThrow(/financial evidence/u);
	});

	it("rejects an invalid entitlement date from an authority adapter", async () => {
		const initial = snapshot();
		initial.entitlements = [
			create(BudgetEntitlementSchema, {
				kind: "allowance",
				bucketId: "credit",
				unit: "request",
				periodId: "period",
				remainingUnits: 10,
				observedAt: new Date(NOW).toISOString(),
				validUntil: new Date(VALID).toISOString(),
			}),
		];
		const fx = fixture(initial);
		const invalid = fx.authority.read(new Date(NOW).toISOString());
		const bucket = invalid.entitlements[0];
		if (!bucket) throw new Error("fixture entitlement missing");
		bucket.observedAt = "2026-09-31T00:00:00Z";
		const port: BudgetAdmissionAuthority = {
			...fx.authority,
			read: () => invalid,
		};
		const resolve = fx.bridge(port).resolve;
		if (!resolve) throw new Error("fixture bridge missing resolver");
		await expect(
			resolve({
				budgetId: "hosting",
				tenantId: "tenant",
				bindle: deployment("invalid-entitlement").bindle,
				objective: "maximize-credits",
			}),
		).rejects.toThrow(/timestamp/u);
	});

	it("adopts the gateway's hold once and forbids another transition from spending that authorization", async () => {
		const fx = fixture(),
			deps = deploymentDeps(fx),
			commitment = proposal(input(fx.authority));
		const admitted = await deploy(deps, deployment("adopt"), actorContext);
		expect(admitted.status).toBe("planned");
		if (admitted.status !== "planned" || !admitted.hostingReservationId)
			throw new Error("admission failed");
		const { provider, actions } = hostingProvider();
		const move = createHostingTransitionPlan({
			...blueprint,
			transitionId: "move-one",
			deploymentId: "adopt",
			planDigest: "",
			commitment,
			existingReservationId: admitted.hostingReservationId,
			financialPlanHash: admitted.planHash,
			targetPlanId: admitted.planHash,
			horizonEndMs: END,
			adapterContractDigest: hostingAdapterContractDigest(provider),
			constraints: { ...blueprint.constraints, rollbackHoldUntilMs: 0 },
		});
		const coordinator = createHostingTransitionCoordinator({
			store: deps.store,
			budget: fx.bridge(),
			provider,
			context: {
				tenantId: "tenant",
				actor: { kind: "service", id: "controller" },
				fenceToken: 1n,
			},
			nowMs: () => NOW,
			authorize: async () => ({ allowed: true }),
		});
		await coordinator.propose(move);
		expect((await coordinator.reserve("move-one")).phase).toBe(
			HostingTransitionPhase.PREPARING,
		);
		expect(actions).toEqual([]);
		expect(fx.authority.read(new Date(NOW).toISOString()).reservedMicros).toBe(
			60,
		);
		const reused = createHostingTransitionPlan({
			...move,
			transitionId: "move-two",
			planDigest: "",
		});
		await coordinator.propose(reused);
		expect((await coordinator.reserve("move-two")).phase).toBe(
			HostingTransitionPhase.BLOCKED,
		);
		expect(actions).toEqual([]);
		expect(fx.authority.read(new Date(NOW).toISOString()).reservedMicros).toBe(
			60,
		);
		await coordinator.dispatch("move-one");
		await coordinator.observe("move-one");
		await coordinator.dispatch("move-one");
		await coordinator.observe("move-one");
		await coordinator.observe("move-one");
		await coordinator.dispatch("move-one");
		await coordinator.observe("move-one");
		const completed = await coordinator.observe("move-one");
		expect(completed.phase).toBe(HostingTransitionPhase.SETTLED);
		expect(completed.sourceRetirementConfirmed).toBe(true);
		expect(actions).toHaveLength(3);
		expect(fx.authority.read(new Date(NOW).toISOString())).toMatchObject({
			reservedMicros: 0,
			spentMicros: 40,
		});
	});
	it("enforces the shared ceiling through the actual cloud gateway and replays its planned result", async () => {
		const fx = fixture(),
			first = deploymentDeps(fx),
			second = deploymentDeps(fx, fx.open());
		const results = await Promise.all([
			deploy(first, deployment("one"), actorContext),
			deploy(second, deployment("two"), actorContext),
		]);
		expect(results.map((result) => result.status).sort()).toEqual([
			"planned",
			"rejected",
		]);
		const index = results.findIndex((result) => result.status === "planned"),
			winner = index === 0 ? first : second;
		const repeated = await deploy(
			winner,
			deployment(index === 0 ? "one" : "two"),
			actorContext,
		);
		expect(repeated).toEqual(results[index]);
		expect(fx.authority.read(new Date(NOW).toISOString()).reservedMicros).toBe(
			60,
		);
	});
	it("keeps the durable hold when the process fails between reservation and gateway facts", async () => {
		const fx = fixture(),
			deps = deploymentDeps(fx),
			append = deps.store.append.bind(deps.store);
		const interruptedAppend: typeof deps.store.append = async (
			streamId,
			events,
			options,
		) => {
			if (events.some((event) => event.type === "hosting.BudgetReserved"))
				throw new Error("process stopped before activation facts");
			return append(streamId, events, options);
		};
		await expect(
			deploy(
				{ ...deps, store: { ...deps.store, append: interruptedAppend } },
				deployment("crash"),
				actorContext,
			),
		).rejects.toThrow("process stopped");
		const restarted = fx.open();
		expect(restarted.read(new Date(NOW).toISOString()).reservedMicros).toBe(60);
		expect(restarted.lookup("hosting:tenant:crash")?.status).toBe("held");
		await expect(
			deploy(deps, deployment("crash"), actorContext),
		).rejects.toThrow("pending");
		expect(restarted.read(new Date(NOW).toISOString()).reservedMicros).toBe(60);
	});
	it("admits one of two 60-micro commitments against a 100-micro budget across SQLite connections", async () => {
		const fx = fixture(),
			other = fx.open(),
			first = fx.bridge(),
			second = fx.bridge(other);
		const a = proposal(input(fx.authority)),
			b = proposal(input(other));
		const results = await Promise.all([
			reserve(first, "one", a),
			reserve(second, "two", b),
		]);
		expect(
			results.filter((result) => result.ok),
			JSON.stringify(results),
		).toHaveLength(1);
		expect(fx.authority.read(new Date(NOW).toISOString()).reservedMicros).toBe(
			60,
		);
	});
	it("holds shared free allocation exactly once even when both proposals have zero paid cost", async () => {
		const initial = snapshot();
		initial.entitlements = [
			create(BudgetEntitlementSchema, {
				bucketId: "shared",
				kind: "allowance",
				unit: "request",
				periodId: "period",
				remainingUnits: 1,
				reservedUnits: 0,
				observedAt: new Date(NOW).toISOString(),
				validUntil: new Date(VALID).toISOString(),
			}),
		];
		const fx = fixture(initial),
			other = fx.open(),
			a = proposal(input(fx.authority)),
			b = proposal(input(other));
		expect(a.reservedMicros).toBe(0);
		const results = await Promise.all([
			reserve(fx.bridge(), "one", a),
			reserve(fx.bridge(other), "two", b),
		]);
		expect(results.filter((result) => result.ok)).toHaveLength(1);
		expect(
			fx.authority.read(new Date(NOW).toISOString()).entitlements[0]
				?.reservedUnits,
		).toBe(1);
	});
	it("rejects cross-tenant evidence and understated financial allocations", async () => {
		const fx = fixture(),
			valid = proposal(input(fx.authority));
		expect(
			(await reserve(fx.bridge(), "foreign", { ...valid, tenantId: "foreign" }))
				.ok,
		).toBe(false);
		expect(
			(
				await reserve(fx.bridge(), "understated", {
					...valid,
					reservedMicros: 1,
				})
			).ok,
		).toBe(false);
		const forged = structuredClone(valid);
		forged.evidence.quotes[0].rateMicros = 1;
		const recomputed = proposal(forged.evidence);
		expect((await reserve(fx.bridge(), "forged-trusted", recomputed)).ok).toBe(
			false,
		);
		expect(fx.authority.read(new Date(NOW).toISOString()).reservedMicros).toBe(
			0,
		);
	});
	it("rejects a genuine partial commitment that omits a resource from trusted usage evidence", async () => {
		const fx = fixture(),
			original = input(fx.authority);
		const evidence: HostingPlanningInput = {
			...original,
			usages: [
				...original.usages,
				{ ...original.usages[0], resourceName: "worker" },
			],
			quotes: [
				...original.quotes,
				{ ...original.quotes[0], id: "quote:worker", resourceName: "worker" },
			],
		};
		const partial = proposal(evidence);
		expect(
			partial.allocations.map((allocation) => allocation.resourceName),
		).toEqual(["app"]);
		const bridge = fx.bridge(fx.authority, {
			revalidate: async () => evidence,
		});
		expect(await reserve(bridge, "partial", partial)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("every resource"),
		});
		expect(fx.authority.lookup("partial")).toBeUndefined();
	});
	it("reserves a fractional time allowance exactly in integer base units", async () => {
		const initial = snapshot();
		initial.entitlements = [
			create(BudgetEntitlementSchema, {
				bucketId: "half-hour",
				kind: "allowance",
				unit: "time-ms",
				periodId: "period",
				remainingUnits: 1_800_000,
				observedAt: new Date(NOW).toISOString(),
				validUntil: new Date(VALID).toISOString(),
			}),
		];
		const fx = fixture(initial),
			ordinary = input(fx.authority);
		const evidence: HostingPlanningInput = {
			...ordinary,
			quotes: ordinary.quotes.map((quote) => ({
				...quote,
				billingUnit: "hour",
			})),
			usages: [
				{
					resourceName: "app",
					unit: "time-ms",
					expectedQuantity: 1_800_000,
					boundedQuantity: 1_800_000,
				},
			],
			entitlements: ordinary.entitlements.map((entitlement) => ({
				...entitlement,
				unit: "hour",
				remainingQuantity: 0.5,
			})),
		};
		const commitment = proposal(evidence),
			bridge = fx.bridge(fx.authority, { revalidate: async () => evidence });
		expect(commitment.reservedMicros).toBe(0);
		expect(await reserve(bridge, "time", commitment)).toMatchObject({
			ok: true,
		});
		expect(
			fx.authority.read(new Date(NOW).toISOString()).entitlements[0]
				?.reservedUnits,
		).toBe(1_800_000);
	});
	it("rechecks the trusted clock after asynchronous financial revalidation", async () => {
		const fx = fixture(),
			commitment = proposal(input(fx.authority));
		const bridge = fx.bridge(fx.authority, {
			revalidate: async () => {
				const evidence = input(fx.authority);
				fx.setClock(VALID);
				return evidence;
			},
		});
		expect((await reserve(bridge, "late", commitment)).ok).toBe(false);
		expect(fx.authority.lookup("late")).toBeUndefined();
	});
	it("reopens a crash-persisted reservation and replays only its identical authorization", async () => {
		const fx = fixture(),
			commitment = proposal(input(fx.authority));
		expect((await reserve(fx.bridge(), "one", commitment)).ok).toBe(true);
		const restarted = fx.bridge(fx.open());
		expect(await restarted.lookup(ref("one", commitment))).toMatchObject({
			status: "held",
			reservedMicros: 60,
		});
		expect((await reserve(restarted, "one", commitment)).ok).toBe(true);
		expect(fx.authority.read(new Date(NOW).toISOString()).reservedMicros).toBe(
			60,
		);
		expect(
			(
				await restarted.reserve({
					reservationId: "one",
					planHash: `sha256:${"b".repeat(64)}`,
					commitment,
				})
			).ok,
		).toBe(false);
	});
	it("retains unknown charges and requires authoritative retirement/usage evidence to settle", async () => {
		const fx = fixture(),
			bridge = fx.bridge(),
			commitment = proposal(input(fx.authority));
		await reserve(bridge, "one", commitment);
		await bridge.uncertain({
			...ref("one", commitment),
			reason: "provider response lost",
		});
		expect(await bridge.lookup(ref("one", commitment))).toMatchObject({
			status: "uncertain",
			reservedMicros: 60,
		});
		expect((await reserve(bridge, "one", commitment)).ok).toBe(false);
		const bad = fx.bridge(fx.authority, {
			settlement: async () => {
				throw new Error("source retirement remains unconfirmed");
			},
		});
		expect(
			(
				await bad.settle({
					...ref("one", commitment),
					settledMicros: 40,
					evidenceRef: "usage",
					sourceStoppedEvidenceRef: "unconfirmed",
				})
			).ok,
		).toBe(false);
		expect(fx.authority.read(new Date(NOW).toISOString()).reservedMicros).toBe(
			60,
		);
		expect(
			(
				await bridge.settle({
					...ref("one", commitment),
					settledMicros: 40,
					evidenceRef: "usage:verified",
					sourceStoppedEvidenceRef: "retirement:verified",
				})
			).ok,
		).toBe(true);
		expect(await bridge.lookup(ref("one", commitment))).toMatchObject({
			status: "settled",
			settledMicros: 40,
		});
		expect(
			(
				await bridge.settle({
					...ref("one", commitment),
					settledMicros: 40,
					evidenceRef: "usage:verified",
					sourceStoppedEvidenceRef: "retirement:verified",
				})
			).ok,
		).toBe(true);
		expect(fx.authority.read(new Date(NOW).toISOString()).spentMicros).toBe(40);
	});
	it("refuses settlement evidence whose entitlement claim has no kind", async () => {
		const fx = fixture(),
			commitment = proposal(input(fx.authority));
		await reserve(fx.bridge(), "one", commitment);
		let settled = 0;
		const authority: BudgetAdmissionAuthority = {
			...fx.authority,
			settle: (...args) => {
				settled++;
				return fx.authority.settle(...args);
			},
		};
		const bridge = fx.bridge(authority, {
			settlement: async (request) => ({
				actualMicros: request.settledMicros,
				usageEvidenceRef: request.evidenceRef,
				sourceStoppedEvidenceRef: request.sourceStoppedEvidenceRef,
				providerAccounts: [
					create(ProviderAccountExposureSchema, {
						providerAccountId: "account:host",
						liabilityMicros: request.settledMicros,
					}),
				],
				entitlementClaims: [
					create(EntitlementClaimSchema, {
						bucketId: "free",
						unit: "request",
						units: 1,
						kind: "",
					}),
				],
			}),
		});
		expect(
			(
				await bridge.settle({
					...ref("one", commitment),
					settledMicros: 40,
					evidenceRef: "usage",
					sourceStoppedEvidenceRef: "retired",
				})
			).ok,
		).toBe(false);
		expect(settled).toBe(0);
	});
	it("records an actual overrun even when the caller understates the settlement", async () => {
		const fx = fixture(),
			commitment = proposal(input(fx.authority)),
			bridge = fx.bridge(fx.authority, {
				settlement: async (request) => ({
					actualMicros: 120,
					usageEvidenceRef: request.evidenceRef,
					sourceStoppedEvidenceRef: request.sourceStoppedEvidenceRef,
					providerAccounts: [
						create(ProviderAccountExposureSchema, {
							providerAccountId: "account:host",
							liabilityMicros: 120,
						}),
					],
					entitlementClaims: [],
				}),
			});
		await reserve(bridge, "one", commitment);
		expect(
			(
				await bridge.settle({
					...ref("one", commitment),
					settledMicros: 60,
					evidenceRef: "actual-usage",
					sourceStoppedEvidenceRef: "retired",
				})
			).ok,
		).toBe(false);
		expect(fx.authority.read(new Date(NOW).toISOString())).toMatchObject({
			spentMicros: 120,
			reservedMicros: 0,
		});
		expect(() => proposal(input(fx.authority))).toThrow("aggregate budget");
	});
	it("rejects stale policy/period proposals and respects external commitments plus protected recovery", async () => {
		const initial = snapshot();
		initial.externalCommittedMicros = 20;
		initial.unresolvedMicros = 10;
		initial.recoveryReserveMicros = 15;
		const fx = fixture(initial);
		expect(() => proposal(input(fx.authority))).toThrow("aggregate budget");
		const second = fixture(),
			prior = proposal(input(second.authority)),
			current = second.authority.read(new Date(NOW).toISOString());
		second.authority.configure(
			create(BudgetLedgerSnapshotSchema, {
				...current,
				identity: { ...current.identity, policyRevision: "r2" },
				limitMicros: 50,
			}),
			current.seq,
			new Date(NOW).toISOString(),
		);
		expect((await reserve(second.bridge(), "stale", prior)).ok).toBe(false);
	});
});

describe("hosting execution of an admitted deployment", () => {
	const session = {
		tenant: "tenant",
		principal: { kind: "user", id: "operator" },
	} as const;
	async function admitted(
		overrides: Partial<
			Parameters<typeof createProductionHostingExecution>[0]
		> = {},
		behaviour: HostingBehaviour = {},
	) {
		const fx = fixture();
		const deps = deploymentDeps(fx);
		const admission = await deploy(deps, deployment("app"), actorContext);
		if (admission.status !== "planned") throw new Error("admission failed");
		const { provider, actions } = hostingProvider(behaviour);
		const template = {
			...blueprint,
			transitionId: "app-move",
			deploymentId: "app",
			horizonEndMs: END,
			adapterContractDigest: hostingAdapterContractDigest(provider),
			constraints: { ...blueprint.constraints, rollbackHoldUntilMs: 0 },
		};
		const retirement = {
			...template,
			transitionId: "app-retirement",
			intent: "decommission",
			sourcePlanId: admission.planHash,
			sourceIncarnationId: "app-move",
			targetPlanId: "retired",
			constraints: {
				...template.constraints,
				minimumHealthyBackends: 0,
				interruptionAllowed: true,
			},
		};
		const resolved: unknown[] = [];
		const cleanupQuotes = (evidence: HostingPlanningInput) => ({
			...evidence,
			quotes: evidence.quotes.map((quote) => ({
				...quote,
				components: [
					{
						id: "cleanup",
						costClass: "cleanup",
						providerAccountId: "account:host",
						expectedMicros: 0,
						boundedMicros: 0,
						entitlementId: "",
					},
				],
			})),
		});
		const evidence = async () => cleanupQuotes(input(fx.authority));
		const budget = fx.bridge(fx.authority, {
			resolve: async (request) => {
				resolved.push(request.intent);
				return evidence();
			},
			revalidate: async (request) =>
				request.planHash === admission.planHash
					? input(fx.authority)
					: evidence(),
		});
		const open = (more: typeof overrides = {}) =>
			createProductionHostingExecution({
				store: deps.store,
				budget,
				budgetId: "hosting",
				provider,
				context: {
					tenantId: "tenant",
					actor: { kind: "user", id: "operator" },
					fenceToken: 1n,
				},
				nowMs: behaviour.nowMs ?? (() => NOW),
				authorize: async () => ({ allowed: true }),
				templates: new Map([["app", template]]),
				decommissionTemplates: new Map([["app", retirement]]),
				...overrides,
				...more,
			});
		const { bindle } = deployment("app");
		return {
			fx,
			deps,
			admission,
			actions,
			provider,
			resolved,
			template,
			retirement,
			open,
			down: { deploymentId: "app", session, bindle },
		};
	}

	it("deploys once, retires once and refuses to revive the retired deployment", async () => {
		const app = await admitted();
		const host = app.open();
		const up = { admission: app.admission, session };
		expect(await host.execution.up(up)).toMatchObject({
			status: "deployed",
			provisioned: ["app"],
		});
		const deployed = [...app.actions];
		expect(await app.open().execution.up(up)).toMatchObject({
			status: "deployed",
		});
		expect(app.actions).toEqual(deployed);
		expect((await host.status("app"))?.plan?.transitionId).toBe("app-move");

		const down = await host.execution.down(app.down);
		expect(down, JSON.stringify(down)).toMatchObject({ status: "destroyed" });
		expect(app.resolved).toEqual(["decommission"]);
		const retired = [...app.actions];
		expect(await app.open().execution.down(app.down)).toMatchObject({
			status: "destroyed",
		});
		expect(app.actions).toEqual(retired);
		const unreadable = {
			...app.provider,
			describeTeardown: async () => {
				throw new Error("artifact removed");
			},
		};
		expect(
			await app.open({ provider: unreadable }).execution.down(app.down),
		).toMatchObject({
			status: "destroyed",
			progress: [
				{},
				{
					type: "resource.KeptUnknown",
					detail: expect.stringContaining("artifact removed"),
				},
			],
		});
		expect((await host.status("app"))?.plan?.transitionId).toBe(
			"app-retirement",
		);
		await expect(host.execution.up(up)).rejects.toThrow("retiring or retired");
	});

	it("restores the source and confirms cleanup when a deployment is cancelled mid-move", async () => {
		const app = await admitted();
		const host = app.open({ maximumStepsPerResume: 1 });
		expect(
			await host.execution.up({ admission: app.admission, session }),
		).toMatchObject({ status: "waiting", provisioned: [] });
		expect(app.actions).toEqual([]);
		const down = await app.open().execution.down(app.down);
		expect(down, JSON.stringify(down)).toMatchObject({ status: "destroyed" });
		expect(app.actions).not.toContain(HostingTransitionAction.PREPARE);
		const finished = [...app.actions];
		const ledger = app.fx.authority.read(new Date(NOW).toISOString());
		for (const options of [{}, { decommissionTemplates: new Map() }])
			expect(await app.open(options).execution.down(app.down)).toEqual(down);
		expect(app.actions).toEqual(finished);
		expect(app.resolved).toEqual([]);
		expect(app.fx.authority.read(new Date(NOW).toISOString())).toEqual(ledger);
	});

	it.each(["up", "down"])(
		"retires the restored version after %s rolled a failed upgrade back",
		async (trigger) => {
			const app = await admitted(
				{},
				{
					observe: ({ operation }) =>
						operation.action === HostingTransitionAction.VERIFY
							? { outcome: "failed" }
							: {},
				},
			);
			const templates = new Map([
				["app", { ...app.template, sourceIncarnationId: "v1" }],
			]);
			const open = (retirement: typeof app.retirement) =>
				app.open({
					templates,
					decommissionTemplates: new Map([["app", retirement]]),
				});
			const up = await app
				.open({
					templates,
					maximumStepsPerResume: trigger === "down" ? 1 : 32,
				})
				.execution.up({ admission: app.admission, session });
			expect(up.status).toBe(trigger === "up" ? "rolled-back" : "waiting");
			for (let run = 0; run < 2; run++)
				await expect(
					open(app.retirement).execution.down(app.down),
				).rejects.toMatchObject({
					code: "HOBO_HOSTING_NOT_CONFIGURED",
					remediation: [
						expect.stringContaining(
							`${app.template.sourcePlanId} of transition v1`,
						),
					],
				});
			expect(app.actions).not.toContain(HostingTransitionAction.RETIRE);
			const down = await open({
				...app.retirement,
				sourcePlanId: app.template.sourcePlanId,
				sourceIncarnationId: "v1",
			}).execution.down(app.down);
			expect(down, JSON.stringify(down)).toMatchObject({ status: "destroyed" });
			expect(app.actions.at(-1)).toBe(HostingTransitionAction.RETIRE);
			expect(
				await app
					.open({
						templates,
						provider: {
							...app.provider,
							unconfirmedRoute: async (_plan, side) => `route:${side}`,
						},
						decommissionTemplates: new Map([
							[
								"app",
								{
									...app.retirement,
									sourcePlanId: app.template.sourcePlanId,
									sourceIncarnationId: "v1",
								},
							],
						]),
					})
					.execution.down(app.down),
			).toMatchObject({
				status: "needs-human",
				unverifiedResources: ["route:source"],
			});
		},
	);

	it("leaves a cancelled deployment to down instead of tearing it down in up", async () => {
		const app = await admitted();
		const up = { admission: app.admission, session };
		await app.open({ maximumStepsPerResume: 1 }).execution.up(up);
		await app.open().cancel("app");
		expect(await app.open().execution.up(up)).toMatchObject({
			status: "needs-human",
			progress: [{ detail: expect.stringContaining("run `hobo down`") }],
		});
		expect(app.actions).toEqual([]);
	});

	it("says a deployment still runs while its own bill is open", async () => {
		let clock = NOW;
		let final = false;
		const app = await admitted(
			{},
			{
				nowMs: () => clock,
				observe: ({ plan, operation }) =>
					plan.intent !== "decommission" &&
					operation.action === HostingTransitionAction.SETTLE
						? { usageFinal: final }
						: {},
			},
		);
		await app.open().execution.up({ admission: app.admission, session });
		const deployed = [...app.actions];
		expect(await app.open().execution.down(app.down)).toMatchObject({
			status: "needs-human",
			progress: [{ detail: expect.stringContaining("still running") }],
		});
		expect(app.actions).toEqual(deployed);
		final = true;
		clock += 10;
		expect(await app.open().execution.down(app.down)).toMatchObject({
			status: "destroyed",
		});
	});

	it("asks for no second teardown when a retired deployment is blocked", async () => {
		const app = await admitted(
			{},
			{
				observe: ({ plan, operation }) =>
					plan.intent === "decommission" &&
					operation.action === HostingTransitionAction.SETTLE
						? { outcome: "failed" }
						: {},
			},
		);
		await app.open().execution.up({ admission: app.admission, session });
		const down = await app.open().execution.down(app.down);
		expect(down).toMatchObject({
			status: "needs-human",
			progress: [
				{},
				{
					type: "resource.BudgetHeld",
					detail: expect.stringContaining("no new decommission template"),
				},
			],
		});
		expect(JSON.stringify(down)).not.toContain("new transition ID");
	});

	it("waits after a provider timeout while retiring and never deletes twice", async () => {
		let clock = NOW;
		let gone = false;
		const app = await admitted(
			{},
			{
				nowMs: () => clock,
				execute: async ({ plan }) => {
					if (plan.intent === "decommission")
						throw new Error("provider timed out");
				},
				observe: ({ plan, operation }) =>
					plan.intent === "decommission" &&
					operation.action === HostingTransitionAction.RETIRE &&
					!gone
						? { outcome: "pending", ready: false, sourceRetired: false }
						: {},
			},
		);
		await app.open().execution.up({ admission: app.admission, session });
		const deployed = app.actions.length;
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(await app.open().execution.down(app.down)).toMatchObject({
				status: "needs-human",
			});
			clock += 10;
		}
		gone = true;
		expect(await app.open().execution.down(app.down)).toMatchObject({
			status: "destroyed",
		});
		expect(app.actions.slice(deployed)).toEqual([
			HostingTransitionAction.RETIRE,
		]);
	});

	it("finishes an interrupted retirement and settles its bill once it is final", async () => {
		let clock = NOW;
		let final = false;
		const app = await admitted(
			{},
			{
				nowMs: () => clock,
				observe: ({ plan, operation }) =>
					plan.intent === "decommission" &&
					operation.action === HostingTransitionAction.SETTLE
						? { usageFinal: final, settledMicros: 25 }
						: {},
			},
		);
		await app.open().execution.up({ admission: app.admission, session });
		const deployed = app.actions.length;
		const ledger = () => app.fx.authority.read(new Date(NOW).toISOString());
		expect(ledger()).toMatchObject({ spentMicros: 40, reservedMicros: 0 });
		expect(
			await app.open({ maximumStepsPerResume: 1 }).execution.down(app.down),
		).toMatchObject({ status: "needs-human" });
		expect(app.actions).toHaveLength(deployed);

		expect(await app.open().execution.down(app.down)).toMatchObject({
			status: "needs-human",
			progress: [{ detail: expect.stringContaining("final usage") }],
		});
		expect(ledger()).toMatchObject({ spentMicros: 40, reservedMicros: 60 });
		final = true;
		clock += 10;
		const down = await app.open().execution.down(app.down);
		expect(down).toMatchObject({ status: "destroyed" });
		const settled = ledger();
		expect(settled).toMatchObject({ spentMicros: 65, reservedMicros: 0 });
		expect(await app.open().execution.down(app.down)).toEqual(down);
		expect(ledger()).toEqual(settled);
		expect(app.actions.slice(deployed)).toEqual([
			HostingTransitionAction.RETIRE,
		]);
		expect(app.resolved).toEqual(["decommission"]);
	});

	it("refuses another principal, an unapproved deployment and an admission it cannot find", async () => {
		const app = await admitted();
		const { admission } = app;
		const host = app.open();
		for (const foreign of [
			{ ...session, tenant: "other" },
			{ ...session, principal: { ...session.principal, id: "intruder" } },
		]) {
			await expect(
				host.execution.up({ admission, session: foreign }),
			).rejects.toThrow("authenticated runtime scope");
			await expect(
				host.execution.down({ ...app.down, session: foreign }),
			).rejects.toThrow("authenticated runtime scope");
		}
		const { hostingReservationId: _hold, ...unfunded } = admission;
		for (const [altered, reason] of [
			[unfunded, "requires a reservation"],
			[{ ...admission, deploymentId: "other" }, "no approved hosting"],
			[{ ...admission, planHash: PLAN }, "exact funded deployment artifact"],
			[
				{ ...admission, hostingReservationId: "another-hold" },
				"not durably recorded",
			],
		] as const)
			await expect(
				host.execution.up({ admission: altered, session }),
			).rejects.toThrow(reason);
		await expect(
			app
				.open({
					templates: new Map([["app", { ...app.template, tenantId: "other" }]]),
				})
				.execution.up({ admission, session }),
		).rejects.toThrow("another deployment or tenant");
		await expect(host.execution.down(app.down)).rejects.toMatchObject({
			code: "HOBO_HOSTING_UNKNOWN",
			message: expect.stringContaining("unrecorded"),
			remediation: [expect.stringContaining("hobo cd hosting-status app")],
		});
		await expect(host.resumeDeployment("app")).rejects.toThrow("unknown");
		for (const maximumStepsPerResume of [0, 1.5, 257])
			expect(() => app.open({ maximumStepsPerResume })).toThrow("bounded");
		expect(app.actions).toEqual([]);
	});

	it("keeps a deployment running when its retirement is not approved or priced", async () => {
		const app = await admitted();
		await app.open().execution.up({ admission: app.admission, session });
		const deployed = [...app.actions];
		const quoted = app.fx.bridge();
		const { resolve: _resolve, ...unpriced } = quoted;
		for (const [options, reason, code] of [
			[
				{ decommissionTemplates: new Map() },
				"approved decommission policy",
				"HOBO_HOSTING_NOT_CONFIGURED",
			],
			[
				{ budget: unpriced },
				"approved decommission policy",
				"HOBO_HOSTING_NOT_CONFIGURED",
			],
			[
				{
					decommissionTemplates: new Map([
						["app", { ...app.retirement, sourcePlanId: "older" }],
					]),
				},
				"active deployment artifact",
				"HOBO_HOSTING_NOT_CONFIGURED",
			],
			[
				{
					provider: {
						...app.provider,
						describeTeardown: async () => {
							throw new Error("store unavailable");
						},
					},
				},
				"store unavailable",
				"HOBO_HOSTING_EVIDENCE_INVALID",
			],
			[
				{ budget: quoted },
				"bounded cleanup quote",
				"HOBO_HOSTING_EVIDENCE_INVALID",
			],
			[
				{
					budget: {
						...quoted,
						resolve: async () => {
							const evidence = input(app.fx.authority);
							return {
								...evidence,
								budget: { ...evidence.budget, tenantId: "other" },
							};
						},
					},
				},
				"another tenant or budget",
				"HOBO_HOSTING_EVIDENCE_INVALID",
			],
		] as const)
			await expect(
				app.open(options).execution.down(app.down),
				reason,
			).rejects.toMatchObject({
				code,
				message: expect.stringContaining(reason),
				remediation: [expect.any(String)],
			});
		expect(app.actions).toEqual(deployed);
	});
});
