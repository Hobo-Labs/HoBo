import { createHash, randomUUID } from "node:crypto";
import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import {
	allowDecision,
	parseTenantId,
	type RoutingPlan,
	type RoutingPlanId,
	type TrafficRoutingPort,
} from "@hobo/core";
import {
	foldBudgetSignals,
	scopedBudgetSignalUpdate,
} from "@hobo/economics-broker";
import { decideCandidateDispatch } from "@hobo/economics-dispatcher";
import {
	BudgetRouterError,
	selectBudgetTarget,
} from "#hobo/economics-backend-routing/budget-target";
import {
	checkoutRevision,
	checkoutRevisionHeader,
} from "#hobo/example-try-site/checkout/application";
import {
	CUTOVER_EVENTS,
	createRoutingControlLoop,
	type RoutingControlLoopOptions,
	type RoutingControlOutcome,
	RoutingControlStateRecordSchema,
	type RoutingTopology,
	synthesizeRoutingPlan,
} from "#hobo/stations";

const microsPerDollar = 1_000_000;
const rampSteps = [10, 50, 100] as const;
const baselineProbes = 5;
const refusalAttempts = 5;
const restoredProbes = 3;
const pendingProbes = 3;
const settlingAttempts = 60;
const settledAnswers = 10;
const restoreAttempts = 5;
const restorePauseMs = 2_000;
const minimumRampProbes = 120;
const requiredIntervalMs = 1_000;
const requestTimeoutMs = 5_000;
const longestRecoveryMs = 60_000;
const poolHealthWaitMs = 120_000;
const poolRecheckMs = 15_000;
const poolHealthPauseMs = 5_000;
const canaryProbeFactor = 3;
const faultStep = 50;
const longestPoolReadMs = 30_000;
const longestOverheadMs = 300_000;

export const minSavingsToSwitchMicros = microsPerDollar;

const service = "checkout";
const stationId = "station:staging";
const tenantId = parseTenantId("tenant-staging");

export const incumbentId = "backend:a";
export const destinationId = "backend:b";
const seedPlanId = `plan:${service}:seed`;
export const cutoverPlanIds = [
	seedPlanId,
	...[...rampSteps, 0].map(
		(percent) => `plan:${service}:${stationId}:r1:p${percent}`,
	),
];

export const longestRunMs = ({
	probeIntervalMs,
	probesPerStep,
}: Pick<CutoverOptions, "probeIntervalMs" | "probesPerStep">) =>
	2 * settlingAttempts * (probeIntervalMs + requestTimeoutMs) +
	Math.max(probeIntervalMs, requestTimeoutMs) *
		(baselineProbes +
			refusalAttempts +
			rampSteps.length * canaryProbeFactor * probesPerStep) +
	(poolHealthWaitMs + poolRecheckMs + 2 * longestPoolReadMs) *
		(rampSteps.length + 1) +
	restoreAttempts * restorePauseMs +
	longestOverheadMs;

export const syntheticOffers = {
	[incumbentId]: { host: "AWS", monthlyUsd: 8, creditUsd: 8 },
	[destinationId]: { host: "Cloudflare", monthlyUsd: 3, creditUsd: 0 },
} as const;
const syntheticCapUsd = 5;
const syntheticRefusalCapUsd = 2;

type BackendId = keyof typeof syntheticOffers;
type Execution = "local-loopback" | "emulated" | "live";
type RampStep = (typeof rampSteps)[number];
type Stage = "baseline" | "transition" | "restored" | RampStep;

export interface CutoverBinding {
	readonly provider: string;
	readonly execution: Execution;
	readonly port: TrafficRoutingPort;
	readonly endpoints: Readonly<Record<BackendId, string>>;
	readonly probeUrl: string;
	readonly deployedCommit: string | null;
	readonly spend: Readonly<{
		allowanceMicros: number;
		reservedMicros: number;
	}> | null;
	readonly probeHeaders?: (sample: number) => Readonly<Record<string, string>>;
	readonly workloadGets?: () => number;
	readonly stopCanary?: () => Promise<void>;
	readonly poolHealthy?: (
		planId: RoutingPlanId,
		backendId: string,
	) => Promise<{
		readonly healthy?: boolean;
		readonly notes?: readonly string[];
	}>;
	readonly close: () => Promise<void>;
}

export interface CutoverOptions {
	readonly probeIntervalMs: number;
	readonly probesPerStep: number;
	readonly canaryFault: "readiness" | "stop" | null;
	readonly denyRecovery: boolean;
	readonly checkpointFile: string;
	readonly saveCheckpoint: (contents: string) => void;
	readonly loadCheckpoint: () => string;
}

export interface CutoverRuntime {
	readonly fetchImpl: typeof fetch;
	readonly now: () => number;
	readonly pause: (ms: number) => Promise<void>;
	readonly print: (line: string) => void;
	readonly signal: AbortSignal;
}

interface ProbeSample {
	readonly at: string;
	readonly stage: Stage;
	readonly status: number | "error";
	readonly ms: number;
	readonly version: "A" | "B" | null;
}

interface CheckpointReference {
	readonly at: string;
	readonly stateVersion: number;
	readonly revision: number;
	readonly incumbentBackendId: string;
	readonly pending: Readonly<{
		planId: string;
		backendId: string;
		phase: string;
		percent: number;
	}> | null;
	readonly sha256: string;
}

interface RouteWrite {
	readonly at: string;
	readonly planId: string;
}

interface Refusal {
	readonly at: string;
	readonly capMicros: number;
	readonly reason: BudgetRouterError["reason"];
}

interface HealthRecord {
	readonly observedAt: string;
	readonly stage: Stage;
	readonly backendId: BackendId;
	readonly ready: boolean;
	readonly stableUrlServed: boolean | null;
	readonly canaryAnswered: boolean;
	readonly poolHealthy: boolean | null;
	readonly poolNotes: readonly string[];
	readonly healthy: boolean;
}

interface DecisionRecord {
	readonly at: string;
	readonly capMicros: number;
	readonly offers: readonly Readonly<{
		host: string;
		estimateMicros: number;
		creditMicros: number;
		netMicros: number;
	}>[];
	readonly selected: string | null;
	readonly reason: ReturnType<
		ReturnType<typeof createBudget>["select"]
	>["reason"];
	readonly outcome: RoutingControlOutcome["action"];
	readonly outcomeReasons?: readonly string[];
}

export function meetsLiveSampling(
	options: Pick<CutoverOptions, "probeIntervalMs" | "probesPerStep">,
) {
	return (
		options.probeIntervalMs === requiredIntervalMs &&
		options.probesPerStep * rampSteps.length >= minimumRampProbes
	);
}

const policyDecision = allowDecision("staging-policy", {
	subject: { identity: "staging-operator", tenantId, tags: [] },
	action: "routing.plan",
	resource: { kind: "service", id: service, tenantId },
});

function createBudget(endpoints: CutoverBinding["endpoints"]) {
	const targets = {
		[incumbentId]: { id: incumbentId },
		[destinationId]: { id: destinationId },
	} as const;
	const backendIds = [incumbentId, destinationId] as const;
	let capUsd = syntheticCapUsd;
	let creditsActive = true;
	const scope = () => ({
		tenantId,
		budgetId: "hosting",
		periodId: "manual-1",
		policyRevision: `cap-${capUsd}-usd`,
	});
	const offers = () =>
		backendIds.map((id) => ({
			target: targets[id],
			endpointUrl: endpoints[id],
			estimatedMonthlyCostMicros:
				syntheticOffers[id].monthlyUsd * microsPerDollar,
			remainingCreditsMicros: creditsActive
				? syntheticOffers[id].creditUsd * microsPerDollar
				: 0,
			healthy: true,
		}));
	const select = (currentId: string) => {
		const incumbent = Object.values(targets).find(({ id }) => id === currentId);
		try {
			const { selected, reason } = selectBudgetTarget({
				offers: offers(),
				budgetCeilingMicros: capUsd * microsPerDollar,
				minSavingsToSwitchMicros,
				...(incumbent && { incumbent }),
			});
			return { selected: selected.target.id, reason };
		} catch (error) {
			if (error instanceof BudgetRouterError)
				return { selected: null, reason: error.reason };
			throw error;
		}
	};
	return {
		scope,
		select,
		capMicros: () => capUsd * microsPerDollar,
		set(next: { readonly capUsd: number; readonly creditsActive: boolean }) {
			({ capUsd, creditsActive } = next);
		},
		signal(currentId: BackendId) {
			const identity = scope();
			const { monthlyUsd, creditUsd } = syntheticOffers[currentId];
			const signal = foldBudgetSignals(
				[
					{
						type: "meter.UsageRecorded",
						data: { ...identity, costUsd: monthlyUsd },
					},
					...(creditsActive && creditUsd > 0
						? [
								{
									type: "budget.CreditApplied",
									data: { ...identity, amountUsd: creditUsd },
								},
							]
						: []),
				],
				{ budgetUsd: capUsd, thresholds: [1], identity },
			).signals.at(-1);
			if (!signal) throw new Error("Expected a budget transition");
			return signal;
		},
		describe: () => ({
			capMicros: capUsd * microsPerDollar,
			offers: offers().map((offer) => ({
				host: syntheticOffers[offer.target.id].host,
				estimateMicros: offer.estimatedMonthlyCostMicros,
				creditMicros: offer.remainingCreditsMicros,
				netMicros: Math.max(
					0,
					offer.estimatedMonthlyCostMicros - offer.remainingCreditsMicros,
				),
			})),
		}),
	};
}

function startProbe(
	{
		send,
		refusal,
		stage,
		intervalMs,
	}: {
		readonly send: (sample: number) => Promise<Response>;
		readonly refusal: () => Omit<Refusal, "at"> | null;
		readonly stage: () => Stage;
		readonly intervalMs: number;
	},
	greetings: Readonly<Record<"A" | "B", string>>,
	{ now, pause, signal }: CutoverRuntime,
) {
	const samples: ProbeSample[] = [];
	const refusals: Refusal[] = [];
	const waiters = new Set<{
		readonly ready: () => boolean;
		readonly resolve: () => void;
		readonly reject: (reason: Error) => void;
	}>();
	let running = true;
	const versionOf = (body: string) =>
		body === greetings.A ? "A" : body === greetings.B ? "B" : null;
	const sample = async (): Promise<ProbeSample> => {
		const started = now();
		const observed = { at: new Date(started).toISOString(), stage: stage() };
		try {
			const response = await send(samples.length);
			const version = versionOf(await response.text());
			return {
				...observed,
				status: response.status,
				ms: now() - started,
				version,
			};
		} catch {
			return {
				...observed,
				status: "error",
				ms: now() - started,
				version: null,
			};
		}
	};
	const settle = () => {
		for (const waiter of waiters) {
			if (signal.aborted) waiter.reject(signal.reason);
			else if (waiter.ready()) waiter.resolve();
			else continue;
			waiters.delete(waiter);
		}
	};
	const run = async () => {
		while (running) {
			const started = now();
			const refused = refusal();
			if (refused)
				refusals.push({ at: new Date(started).toISOString(), ...refused });
			else samples.push(await sample());
			settle();
			await pause(Math.max(0, intervalMs - (now() - started)));
		}
	};
	let worker: Promise<void> | undefined;
	return {
		samples,
		refusals,
		until: (ready: () => boolean) =>
			new Promise<void>((resolve, reject) => {
				waiters.add({ ready, resolve, reject });
			}),
		start() {
			worker = run();
		},
		async stop() {
			running = false;
			await worker;
		},
	};
}

const isServed = ({ status, version }: ProbeSample) =>
	status === 200 && version !== null;

function summarize(samples: readonly ProbeSample[]) {
	const latencies = samples.map(({ ms }) => ms).sort((a, b) => a - b);
	const quantile = (fraction: number) =>
		latencies[Math.ceil(latencies.length * fraction) - 1] ?? null;
	return {
		probes: samples.length,
		versionA: samples.filter(({ version }) => version === "A").length,
		versionB: samples.filter(({ version }) => version === "B").length,
		failed: samples.filter((sample) => !isServed(sample)).length,
		latencyMs: {
			p50: quantile(0.5),
			p95: quantile(0.95),
			max: latencies.at(-1) ?? null,
		},
	};
}

const residualCharge = (percent: RampStep) => ({
	host: syntheticOffers[incumbentId].host,
	plannedTrafficPercent: 100 - percent,
	syntheticEstimateMicros:
		syntheticOffers[incumbentId].monthlyUsd * microsPerDollar,
	billedMicros: null,
	status: "unknown-until-billed",
});

function longestGapMs(samples: readonly ProbeSample[]) {
	const starts = samples.map(({ at }) => Date.parse(at));
	return starts.reduce(
		(longest, start, index) =>
			Math.max(longest, start - (starts[index - 1] ?? start)),
		0,
	);
}

export async function runCutover(
	binding: CutoverBinding,
	options: CutoverOptions,
	runtime: CutoverRuntime,
) {
	const { now, print, signal } = runtime;
	const clock = () => new Date(now()).toISOString();
	const startedAt = clock();
	const budget = createBudget(binding.endpoints);
	const facts: { readonly type: string; readonly data: unknown }[] = [];
	const health: HealthRecord[] = [];
	const decisions: DecisionRecord[] = [];
	let sentGets = 0;
	let stage: Stage = "baseline";
	let failedAt: number | undefined;
	let recoveryMs: number | null = null;
	const checkpoints: CheckpointReference[] = [];
	const routeWrites: RouteWrite[] = [];
	let denial:
		| Readonly<{
				at: string;
				stage: Stage;
				planId: string;
				routeWrites: number;
		  }>
		| undefined;

	const request = (
		url: string,
		method: "GET" | "HEAD",
		headers: Readonly<Record<string, string>> = {},
	) => {
		if (method === "GET") sentGets++;
		return runtime.fetchImpl(url, {
			method,
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(requestTimeoutMs),
		});
	};
	const isReady = (backendId: BackendId) =>
		request(binding.endpoints[backendId], "HEAD").then(
			(response) =>
				response.status === 200 &&
				response.headers.get(checkoutRevisionHeader) === checkoutRevision,
			() => false,
		);
	const readPoolHealth = async (
		planId: RoutingPlanId,
		backendId: BackendId,
		waitMs: number,
		isFinal: (healthy: boolean | undefined) => boolean,
	) => {
		const deadline = now() + waitMs;
		for (;;) {
			const { healthy, notes = [] } =
				(await binding.poolHealthy?.(planId, backendId)) ?? {};
			if (
				binding.poolHealthy === undefined ||
				isFinal(healthy) ||
				signal.aborted ||
				now() >= deadline
			)
				return { poolHealthy: healthy ?? null, poolNotes: notes };
			await runtime.pause(poolHealthPauseMs);
		}
	};
	const poolBecomesHealthy = async (
		planId: RoutingPlanId,
		backendId: BackendId,
		stopsWaiting: (healthy: boolean | undefined) => boolean = () => false,
	) => {
		const { poolHealthy } = await readPoolHealth(
			planId,
			backendId,
			poolHealthWaitMs,
			(healthy) => healthy === true || stopsWaiting(healthy),
		);
		return binding.poolHealthy === undefined || poolHealthy === true;
	};
	const observeHealth = async (
		backendId: BackendId,
		planId: RoutingPlanId,
		injectedFailure = false,
		readStableUrl?: () => boolean,
		canaryAnswered = true,
	) => {
		const { poolHealthy, poolNotes } = await readPoolHealth(
			planId,
			backendId,
			poolRecheckMs,
			(healthy) => healthy !== undefined || readStableUrl?.() === false,
		);
		const ready = await isReady(backendId);
		const stableUrlServed = readStableUrl?.() ?? null;
		const observation = {
			healthy:
				ready &&
				(binding.poolHealthy === undefined || poolHealthy === true) &&
				stableUrlServed !== false &&
				canaryAnswered &&
				!injectedFailure,
			observedAt: clock(),
			observationId: randomUUID(),
			backendId,
			planId,
		};
		health.push({
			observedAt: observation.observedAt,
			stage,
			backendId,
			ready,
			stableUrlServed,
			canaryAnswered,
			poolHealthy,
			poolNotes,
			healthy: observation.healthy,
		});
		return observation;
	};
	const readGreeting = async (backendId: BackendId) => {
		if (!(await isReady(backendId)))
			throw new Error(
				`${syntheticOffers[backendId].host} does not serve checkout revision ${checkoutRevision}`,
			);
		const response = await request(binding.endpoints[backendId], "GET");
		const body = await response.text();
		if (response.status !== 200 || body === "")
			throw new Error(
				`${syntheticOffers[backendId].host} does not answer checkout`,
			);
		return body;
	};

	const topology: RoutingTopology = {
		service,
		costRouting: "stateless",
		tenantId,
		stationId,
		backends: ([incumbentId, destinationId] as const).map((id) => ({
			id,
			service,
			endpoint: binding.endpoints[id],
			healthy: true,
		})),
	};
	const seed = synthesizeRoutingPlan({
		topology: {
			...topology,
			backends: topology.backends
				.filter(({ id }) => id === incumbentId)
				.map((backend) => ({ ...backend, weight: 100 })),
		},
		policyDecision,
		planId: seedPlanId,
		weightStrategy: "static",
	});
	if (seed.kind !== "plan") throw new Error("The seed route was denied");
	const seedPlan: RoutingPlan = seed.plan;
	const applySeed = async () => {
		try {
			const applied = await binding.port.apply(seedPlan);
			const status = await binding.port.status(seedPlan.planId);
			return {
				realized:
					applied.realized === "full" &&
					status?.active === true &&
					status.realized === "full",
				notes: [...(applied.unmet ?? []), ...(status?.notes ?? [])],
			};
		} catch (error) {
			return {
				realized: false,
				notes: [error instanceof Error ? error.message : String(error)],
			};
		}
	};
	const awaitSeedTraffic = async (interruptible: boolean) => {
		let inARow = 0;
		for (let attempt = 1; ; attempt++) {
			if (interruptible) signal.throwIfAborted();
			const body = await request(
				binding.probeUrl,
				"GET",
				binding.probeHeaders?.(attempt),
			)
				.then((response) => (response.status === 200 ? response.text() : null))
				.catch(() => null);
			inARow = body === greetings.A ? inARow + 1 : 0;
			if (inARow === settledAnswers) return { served: true, gets: attempt };
			if (attempt === settlingAttempts) return { served: false, gets: attempt };
			await runtime.pause(options.probeIntervalMs);
		}
	};
	const restoreSeed = async () => {
		for (let attempt = 1; ; attempt++) {
			const restored = await applySeed();
			if (restored.realized)
				return {
					...restored,
					attempts: attempt,
					...(await awaitSeedTraffic(false)),
				};
			if (attempt === restoreAttempts)
				return { ...restored, attempts: attempt, served: false, gets: 0 };
			await runtime.pause(restorePauseMs);
		}
	};

	const samplingRequired = binding.execution !== "local-loopback";
	const targets = new Set<string | undefined>(Object.values(binding.endpoints));
	const planIds = new Set<string>(cutoverPlanIds);
	const loopOptions: RoutingControlLoopOptions = {
		get budgetScope() {
			return budget.scope();
		},
		admitBudgetSignal: scopedBudgetSignalUpdate,
		ledgerView: () => ({ view: "CreditLedgerView", seq: 0, accounts: [] }),
		persistState: async (state) => {
			const contents = toJsonString(RoutingControlStateRecordSchema, state);
			options.saveCheckpoint(contents);
			checkpoints.push({
				at: clock(),
				stateVersion: state.stateVersion,
				revision: state.revision,
				incumbentBackendId: state.incumbentBackendId,
				pending: state.pendingPlanId
					? {
							planId: state.pendingPlanId,
							backendId: state.pendingBackendId,
							phase: state.pendingPhase,
							percent: state.pendingPercent,
						}
					: null,
				sha256: createHash("sha256").update(contents).digest("hex"),
			});
		},
		beforeApply: async (plan, phase) => {
			if (phase === "restore" && options.denyRecovery) {
				denial = {
					at: clock(),
					stage,
					planId: plan.planId,
					routeWrites: routeWrites.length,
				};
				throw new Error("The recovery allowance was denied");
			}
			if (phase === "ramp") signal.throwIfAborted();
			if (
				!planIds.has(plan.planId) ||
				plan.backends.some(({ endpoint }) => !targets.has(endpoint))
			)
				throw new Error("The cutover refused a route outside its binding");
			stage = "transition";
		},
		dispatch: (dispatched) => {
			const { selected, reason } = budget.select(
				dispatched.incumbentProviderId,
			);
			return selected === null
				? { ok: false, reason }
				: decideCandidateDispatch({
						...dispatched,
						candidates: dispatched.candidates.filter(
							({ id }) => id === selected,
						),
					});
		},
		topology,
		policyDecision,
		costModel: ([incumbentId, destinationId] as const).map((id) => ({
			backendId: id,
			listUnitCost: syntheticOffers[id].monthlyUsd,
		})),
		port: {
			provider: binding.port.provider,
			status: (planId) => binding.port.status(planId),
			apply: (plan) => {
				routeWrites.push({ at: clock(), planId: plan.planId });
				return binding.port.apply(plan);
			},
		},
		stability: { cooldownSeconds: 300 },
		incumbentBackendId: incumbentId,
		units: 1,
		clock,
		cutover: {
			rampSteps,
			precondition: {
				validation: { status: "validated" },
				mechanism: "weighted",
				incumbentPlanId: seedPlan.planId,
				incumbentPlan: seedPlan,
			},
			restorationHealthGate: async ({ plan }) => {
				await poolBecomesHealthy(plan.planId, incumbentId);
				const observation = await observeHealth(incumbentId, plan.planId);
				if (observation.healthy) {
					stage = "restored";
					if (failedAt !== undefined)
						recoveryMs = Date.parse(observation.observedAt) - failedAt;
				}
				return observation;
			},
			healthGate: async ({ plan, percent }) => {
				const step = rampSteps.find((candidate) => candidate === percent);
				if (step === undefined) throw new Error("Unexpected ramp step");
				stage = step;
				const allServed = () => probe.samples.every(isServed);
				const receiving = await poolBecomesHealthy(
					plan.planId,
					destinationId,
					(healthy) =>
						!allServed() || (healthy === false && step !== rampSteps[0]),
				);
				const before = samplesIn(step).length;
				const window = () => samplesIn(step).slice(before);
				const canaryAnswered = () =>
					receiving &&
					(!samplingRequired ||
						window().some(({ version }) => version === "B"));
				if (receiving)
					await probe.until(() => {
						const { length } = window();
						return (
							!allServed() ||
							length >= canaryProbeFactor * options.probesPerStep ||
							(length >= options.probesPerStep && canaryAnswered())
						);
					});
				const faulted = options.canaryFault !== null && step === faultStep;
				if (faulted) failedAt ??= now();
				if (faulted && options.canaryFault === "stop") {
					await binding.stopCanary?.();
					await probe.until(() => !allServed());
				}
				return observeHealth(
					destinationId,
					plan.planId,
					faulted && options.canaryFault === "readiness",
					allServed,
					canaryAnswered(),
				);
			},
		},
		onFact: ({ type, data }) => {
			facts.push({ type, data });
			print(`  fact: ${type}`);
		},
	};
	const loop = createRoutingControlLoop(loopOptions);
	const decide = async (): Promise<RoutingControlOutcome> => {
		const current =
			loop.incumbent() === destinationId ? destinationId : incumbentId;
		const at = clock();
		const { selected, reason } = budget.select(current);
		const outcome = await loop.handleSignal({
			kind: "budget",
			fact: budget.signal(current),
		});
		decisions.push({
			at,
			...budget.describe(),
			selected: selected && syntheticOffers[selected].host,
			reason,
			outcome: outcome.action,
			...("reasons" in outcome && {
				outcomeReasons: outcome.reasons.map(({ code }) => code),
			}),
		});
		return outcome;
	};

	signal.throwIfAborted();
	const greetings = {
		A: await readGreeting(incumbentId),
		B: await readGreeting(destinationId),
	};
	if (greetings.A === greetings.B)
		throw new Error(
			"Both checkout targets answer alike, so exposure is unknown",
		);
	const preflightGets = sentGets;

	signal.throwIfAborted();
	let settlingGets = 0;

	const probe = startProbe(
		{
			send: (sample) =>
				request(binding.probeUrl, "GET", binding.probeHeaders?.(sample)),
			refusal: () => {
				const { selected, reason } = budget.select(loop.incumbent());
				return selected === null &&
					(reason === "budget-exhausted" || reason === "no-healthy-offers")
					? { capMicros: budget.capMicros(), reason }
					: null;
			},
			stage: () => stage,
			intervalMs: options.probeIntervalMs,
		},
		greetings,
		runtime,
	);

	const samplesIn = (...stages: readonly Stage[]) =>
		probe.samples.filter((sample) => stages.includes(sample.stage));
	const workload = () => ({
		sent: sentGets,
		served: binding.workloadGets?.() ?? null,
	});
	let refusalWindow: Readonly<
		Record<"before" | "after", ReturnType<typeof workload>>
	> | null = null;
	let shift: RoutingControlOutcome | undefined;
	let credited: RoutingControlOutcome | undefined;
	let refused: RoutingControlOutcome | undefined;
	let resumed: RoutingControlOutcome | undefined;
	let failure: string | null = null;

	try {
		const seeded = await applySeed();
		if (!seeded.realized)
			throw new Error(
				`The seed route was not realized: ${seeded.notes.join("; ")}`,
			);
		const settled = await awaitSeedTraffic(true);
		settlingGets = settled.gets;
		if (!settled.served)
			throw new Error(
				`The stable URL did not serve ${syntheticOffers[incumbentId].host} after the seed route was applied`,
			);
		probe.start();
		await probe.until(() => samplesIn("baseline").length >= baselineProbes);
		if (samplesIn("baseline").some(({ version }) => version !== "A"))
			throw new Error("The baseline was not served by the seed route");
		credited = await decide();
		if (credited.action !== "noop")
			throw new Error(`The credited decision was ${credited.action}`);
		budget.set({ capUsd: syntheticCapUsd, creditsActive: false });
		shift = await decide();
		signal.throwIfAborted();
		if (options.denyRecovery) {
			if (shift.action !== "reconciliation-required" || !denial)
				throw new Error(`The denied recovery was ${shift.action}`);
			if (denial.stage !== faultStep)
				throw new Error(
					`The canary failed at stage ${denial.stage}, before the injected fault`,
				);
			resumed = await createRoutingControlLoop({
				...loopOptions,
				initialState: fromJsonString(
					RoutingControlStateRecordSchema,
					options.loadCheckpoint(),
				),
			}).reconcilePending();
			const held = samplesIn(faultStep).length + pendingProbes;
			await probe.until(() => samplesIn(faultStep).length >= held);
		} else if (options.canaryFault) {
			if (shift.action === "rolled-back")
				await probe.until(() => samplesIn("restored").length >= restoredProbes);
		} else {
			if (shift.action !== "reapplied")
				throw new Error(`The traffic shift was ${shift.action}`);
			budget.set({ capUsd: syntheticRefusalCapUsd, creditsActive: false });
			await probe.until(() => probe.refusals.length >= 1);
			const before = workload();
			refused = await decide();
			await probe.until(() => probe.refusals.length >= refusalAttempts);
			refusalWindow = { before, after: workload() };
		}
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	}
	await probe.stop();
	const cleanup = await restoreSeed();

	const ramp = samplesIn(...rampSteps);
	const rampSummary = summarize(ramp);
	const [firstRamp] = ramp;
	const lastRamp = ramp.at(-1);
	const rampGapMs =
		firstRamp && lastRamp
			? longestGapMs(
					probe.samples.slice(
						probe.samples.indexOf(firstRamp),
						probe.samples.indexOf(lastRamp) + 1,
					),
				)
			: 0;
	const total = summarize(probe.samples);
	const servedDuringRefusal =
		refusalWindow &&
		(refusalWindow.before.served === null || refusalWindow.after.served === null
			? null
			: refusalWindow.after.served - refusalWindow.before.served);
	const refusalGets = refusalWindow && {
		sentByRunner: refusalWindow.after.sent - refusalWindow.before.sent,
		servedByBackends: servedDuringRefusal,
	};
	const sampling =
		meetsLiveSampling(options) &&
		ramp.length >= minimumRampProbes &&
		rampGapMs < 2 * requiredIntervalMs;
	const lastCheckpoint = checkpoints.at(-1);
	const failedOutsideFault = probe.samples.filter(
		(sample) =>
			!isServed(sample) &&
			(failedAt === undefined ||
				recoveryMs === null ||
				Date.parse(sample.at) + sample.ms < failedAt ||
				Date.parse(sample.at) > failedAt + recoveryMs),
	).length;
	const checks = options.denyRecovery
		? {
				recoveryDenied:
					denial !== undefined && shift?.action === "reconciliation-required",
				recoveryLeftPending:
					lastCheckpoint?.pending?.phase === "restore" &&
					lastCheckpoint.pending.planId === denial?.planId,
				restartStayedPending: resumed?.action === "reconciliation-required",
				noRouteWriteAfterDenial: routeWrites.length === denial?.routeWrites,
				neverReportedRolledBack: facts.every(
					({ type }) => type !== CUTOVER_EVENTS.RolledBack,
				),
				neverReachedFullShift: samplesIn(100).length === 0,
				noFailedProbes: total.failed === 0,
				seedRestored: cleanup.realized && cleanup.served,
			}
		: options.canaryFault
			? {
					rolledBack: shift?.action === "rolled-back",
					incumbentKept: loop.incumbent() === incumbentId,
					recoveredInTime:
						recoveryMs !== null && recoveryMs <= longestRecoveryMs,
					neverReachedFullShift: samplesIn(100).length === 0,
					trafficReturned:
						samplesIn("restored").length >= restoredProbes &&
						samplesIn("restored").every(({ version }) => version === "A"),
					...(options.canaryFault === "stop"
						? {
								canaryServedBeforeFault: samplesIn(10, faultStep).some(
									({ version }) => version === "B",
								),
								onlyTheStoppedCanaryFailed:
									total.failed > 0 && failedOutsideFault === 0,
							}
						: { noFailedProbes: total.failed === 0 }),
					seedRestored: cleanup.realized && cleanup.served,
				}
			: {
					creditSelectedIncumbent: credited?.action === "noop",
					expirySelectedDestination: shift?.action === "reapplied",
					bothVersionsObserved:
						rampSummary.versionA > 0 && rampSummary.versionB > 0,
					destinationServedLast: samplesIn(100).at(-1)?.version === "B",
					noFailedProbes: total.failed === 0,
					budgetRefused:
						refused?.action === "denied" &&
						probe.refusals.length >= refusalAttempts &&
						probe.refusals.every(({ reason }) => reason === "budget-exhausted"),
					noWorkloadGetsWhileRefused:
						refusalGets !== null &&
						refusalGets.sentByRunner === 0 &&
						(refusalGets.servedByBackends ?? 0) === 0,
					seedRestored: cleanup.realized && cleanup.served,
				};
	const passed =
		failure === null &&
		Object.values(checks).every(Boolean) &&
		(sampling || !samplingRequired);

	return {
		schema: "hobo.staging-cutover/v2",
		provider: binding.provider,
		execution: binding.execution,
		checkoutRevision,
		deployedCommit: binding.deployedCommit,
		startedAt,
		finishedAt: clock(),
		passed,
		failure,
		checks,
		sampling: {
			met: sampling,
			required: samplingRequired,
			intervalMs: options.probeIntervalMs,
			minimumProbes: minimumRampProbes,
			longestGapMs: rampGapMs,
		},
		fault:
			failedAt === undefined
				? null
				: {
						kind:
							options.canaryFault === "stop"
								? "canary-process-stopped"
								: "synthetic-readiness-failure",
						at: new Date(failedAt).toISOString(),
						percent: faultStep,
						recoveryMs,
					},
		recoveryDenial: denial
			? {
					kind: "synthetic-recovery-denial",
					at: denial.at,
					planId: denial.planId,
					routeWritesBefore: denial.routeWrites,
					routeWritesAfter: routeWrites.length - denial.routeWrites,
					outcomeAfterRestart: resumed?.action ?? null,
				}
			: null,
		journal: {
			checkpointFile: options.checkpointFile,
			checkpoints,
			routeWrites,
		},
		approval: {
			policyDecision,
			spend: binding.spend,
		},
		decisions,
		outcome: shift?.action ?? null,
		incumbentAfterShift: loop.incumbent(),
		preflightGets,
		settlingGets,
		availability: {
			claim: "observed samples only, not an uptime guarantee",
			...total,
		},
		ramp: rampSummary,
		stages: (["baseline", ...rampSteps, "restored", "transition"] as const).map(
			(name) => ({ stage: name, ...summarize(samplesIn(name)) }),
		),
		refusals: {
			attempts: probe.refusals.length,
			countedAsFailures: false,
			enforcedBy: "HoBo admission in this run, before the request is sent",
			workloadGets: refusalGets,
			samples: probe.refusals,
		},
		costs: {
			pricing: "synthetic",
			billedMicros: null,
			residual: rampSteps.map(residualCharge),
		},
		health,
		cleanup,
		facts,
		samples: probe.samples,
	};
}

export type CutoverReport = Awaited<ReturnType<typeof runCutover>>;
