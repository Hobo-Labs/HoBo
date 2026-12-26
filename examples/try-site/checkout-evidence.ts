import {
	BudgetRouterError,
	selectBudgetTarget,
} from "@hobo/economics-backend-routing";
import { parseCheckoutEvidence } from "./src/_generated/cue/checkout_evidence/parse.js";
import type {
	EvidenceDecision,
	EvidenceFault,
	EvidenceHealth,
	EvidenceRequest,
	EvidenceRoute,
	EvidenceRun,
	EvidenceTotals,
	Host,
	Percent,
	Stage,
} from "./src/_generated/cue/checkout_evidence/types.js";

export const evidenceByteLimit = 1024 * 1024;

const ramp: readonly Percent[] = [10, 50, 100];
const stages: readonly Stage[] = [
	"baseline",
	"transition",
	"ramp-10",
	"ramp-50",
	"ramp-100",
	"restored",
];

interface PricedOffer {
	readonly host: string;
	readonly healthy: boolean;
	readonly estimateMicros: number;
	readonly creditMicros: number;
	readonly netMicros: number;
}

export function netsMatch(offers: readonly Omit<PricedOffer, "healthy">[]) {
	return offers.every(
		({ netMicros, estimateMicros, creditMicros }) =>
			netMicros === Math.max(0, estimateMicros - creditMicros),
	);
}

export function replaySelection({
	offers,
	incumbent,
	capMicros,
	minSavingsToSwitchMicros,
}: {
	readonly offers: readonly PricedOffer[];
	readonly incumbent: string | undefined;
	readonly capMicros: number;
	readonly minSavingsToSwitchMicros: number;
}) {
	const candidates = offers.map((offer) => ({
		target: { host: offer.host },
		endpointUrl: "",
		healthy: offer.healthy,
		remainingCreditsMicros: offer.creditMicros,
		estimatedMonthlyCostMicros: offer.estimateMicros,
	}));
	const current = candidates.find(
		({ target }) => target.host === incumbent,
	)?.target;
	try {
		const { selected, fallback, reason } = selectBudgetTarget({
			offers: candidates,
			...(current && { incumbent: current }),
			budgetCeilingMicros: capMicros,
			minSavingsToSwitchMicros,
		});
		return {
			selected: selected.target.host,
			fallback: fallback?.target.host ?? null,
			reason,
		};
	} catch (error) {
		if (error instanceof BudgetRouterError)
			return { selected: null, fallback: null, reason: error.reason };
		throw error;
	}
}

export function summarizeRequests(
	requests: readonly EvidenceRequest[],
): Omit<EvidenceTotals, "refused"> {
	const latencies = requests.map(({ ms }) => ms).sort((a, b) => a - b);
	const quantile = (fraction: number) =>
		latencies[Math.ceil(latencies.length * fraction) - 1] ?? 0;
	const servedBy = (host: Host) =>
		requests.filter((request) => request.host === host).length;
	return {
		requests: requests.length,
		aws: servedBy("AWS"),
		cloudflare: servedBy("Cloudflare"),
		failed: requests.filter((request) => !isServed(request)).length,
		latencyMs: {
			p50: quantile(0.5),
			p95: quantile(0.95),
			max: latencies.at(-1) ?? 0,
		},
	};
}

function requireMatch(matches: boolean, fact: string): asserts matches {
	if (!matches)
		throw new TypeError(`The checkout evidence disagrees with its ${fact}`);
}

const inOrder = (events: readonly Moment[]) =>
	events.every(
		({ atMs }, index) => index === 0 || atMs >= (events[index - 1]?.atMs ?? 0),
	);

interface Moment {
	readonly atMs: number;
}

const isBetween = (event?: Moment, from?: Moment, to?: Moment) =>
	event !== undefined &&
	event.atMs >= (from?.atMs ?? 0) &&
	event.atMs <= (to?.atMs ?? Number.POSITIVE_INFINITY);

const isServed = ({ status, host }: EvidenceRequest) =>
	status === 200 && host !== null;

function matchesTimeline(run: EvidenceRun, request: EvidenceRequest) {
	const { routes, health } = run;
	const [firstRoute] = routes;
	const { stage, host } = request;
	const finished = { atMs: request.atMs + request.ms };
	if (host === "Cloudflare" && !isBetween(finished, firstRoute)) return false;
	if (stage === "baseline")
		return host !== "Cloudflare" && isBetween(request, undefined, firstRoute);
	if (stage === "restored")
		return host !== "Cloudflare" && isBetween(request, health.at(-1));
	if (stage === "transition")
		return health.some((check, index) =>
			isBetween(request, health[index - 1] ?? run.decisions[1], check),
		);
	const index = routes.findIndex(
		({ cloudflarePercent }) => stage === `ramp-${cloudflarePercent}`,
	);
	return (
		index !== -1 &&
		(stage !== "ramp-100" || host !== "AWS") &&
		isBetween(request, routes[index], routes[index + 1])
	);
}

function matchesStableUrl(run: EvidenceRun, check: EvidenceHealth) {
	if (check.host === "AWS") return check.stableUrlServed === null;
	const finishes = run.requests
		.filter((request) => !isServed(request))
		.map(({ atMs, ms }) => atMs + ms);
	return check.stableUrlServed
		? finishes.every((atMs) => atMs >= check.atMs)
		: finishes.some((atMs) => atMs <= check.atMs);
}

function replayRoutes(run: EvidenceRun) {
	const expected: Percent[] = [];
	let next: Percent | undefined = ramp[0];
	let rolledBack = false;
	for (const [index, check] of run.health.entries()) {
		requireMatch(!rolledBack && next !== undefined, "health checks");
		const writtenAt = run.routes[index]?.atMs;
		requireMatch(
			writtenAt !== undefined && writtenAt <= check.atMs,
			"route changes",
		);
		expected.push(next);
		if (next === 0) {
			requireMatch(check.host === "AWS" && check.healthy, "recovery check");
			rolledBack = true;
			continue;
		}
		requireMatch(
			check.host === "Cloudflare" &&
				check.stage === `ramp-${next}` &&
				check.healthy === (check.ready && check.stableUrlServed === true),
			"health checks",
		);
		next = check.healthy ? ramp[ramp.indexOf(next) + 1] : 0;
	}
	requireMatch(
		(rolledBack || next === undefined) &&
			expected.length === run.routes.length &&
			run.routes.every(
				({ cloudflarePercent }, index) => cloudflarePercent === expected[index],
			),
		"route changes",
	);
	return rolledBack ? "rolled-back" : "reapplied";
}

function replayDecisions(
	{ decisions, routes, health, refusals }: EvidenceRun,
	minSavingsToSwitchMicros: number,
	shiftOutcome: "rolled-back" | "reapplied",
) {
	const [, shift, denied] = decisions;
	const expected =
		shiftOutcome === "reapplied"
			? ["noop", shiftOutcome, "denied"]
			: ["noop", shiftOutcome];
	requireMatch(
		decisions.length === expected.length &&
			decisions.every(({ outcome }, index) => outcome === expected[index]) &&
			isBetween(shift, undefined, routes[0]) &&
			(!denied ||
				(isBetween(denied, health.at(-1)) && isBetween(denied, refusals[0]))),
		"routing decisions",
	);
	let incumbent: Host = "AWS";
	for (const decision of decisions) {
		requireMatch(netsMatch(decision.offers), "net prices");
		const replayed = replaySelection({
			offers: decision.offers.map((offer) => ({ ...offer, healthy: true })),
			incumbent,
			capMicros: decision.capMicros,
			minSavingsToSwitchMicros,
		});
		const outcome =
			decision.selected === null
				? "denied"
				: decision.selected === incumbent
					? "noop"
					: shiftOutcome;
		requireMatch(
			replayed.selected === decision.selected &&
				replayed.reason === decision.reason &&
				outcome === decision.outcome,
			"routing decisions",
		);
		if (decision.selected && outcome === "reapplied")
			incumbent = decision.selected;
	}
}

function replayRequests(run: EvidenceRun) {
	const { requests, refusals, totals } = run;
	const firstRefusal = refusals[0]?.atMs ?? Number.POSITIVE_INFINITY;
	const denied = run.decisions.find(({ outcome }) => outcome === "denied");
	requireMatch(
		requests.every(
			(request) => request.atMs < firstRefusal && matchesTimeline(run, request),
		) &&
			run.health.every(
				(check) =>
					matchesStableUrl(run, check) &&
					(check.host === "AWS" ||
						requests.some(({ stage }) => stage === check.stage)),
			) &&
			refusals.length > 0 === (denied !== undefined) &&
			refusals.every(({ capMicros }) => capMicros === denied?.capMicros),
		"requests",
	);
	const counted = summarizeRequests(requests);
	requireMatch(
		totals.requests === counted.requests &&
			totals.aws === counted.aws &&
			totals.cloudflare === counted.cloudflare &&
			totals.failed === counted.failed &&
			totals.refused === refusals.length &&
			totals.latencyMs.p50 === counted.latencyMs.p50 &&
			totals.latencyMs.p95 === counted.latencyMs.p95 &&
			totals.latencyMs.max === counted.latencyMs.max,
		"totals",
	);
}

function replayRun(run: EvidenceRun, minSavingsToSwitchMicros: number) {
	for (const events of [
		run.decisions,
		run.routes,
		run.health,
		run.requests,
		run.refusals,
	])
		requireMatch(inOrder(events), "clock");
	const outcome = replayRoutes(run);
	replayDecisions(run, minSavingsToSwitchMicros, outcome);
	replayRequests(run);
	return outcome;
}

function replayFault(run: EvidenceRun, fault: EvidenceFault) {
	const recoveredAt = run.health.at(-1)?.atMs ?? 0;
	const failed = run.requests.filter((request) => !isServed(request));
	const lastRamp = run.routes.at(-2)?.atMs ?? Number.POSITIVE_INFINITY;
	requireMatch(
		fault.recoveryMs === recoveredAt - fault.atMs &&
			lastRamp <= fault.atMs &&
			failed.length > 0 &&
			failed.every(
				({ atMs, ms }) => atMs + ms >= fault.atMs && atMs <= recoveredAt,
			),
		"recovery",
	);
}

function describeRun(run: EvidenceRun, fault?: EvidenceFault) {
	const [firstRefusal] = run.refusals;
	const lastRefusal = run.refusals.at(-1);
	const step = {
		decision: (decision: EvidenceDecision) => ({
			...decision,
			kind: "decision" as const,
		}),
		route: (route: EvidenceRoute) => ({ ...route, kind: "route" as const }),
		health: (check: EvidenceHealth) => ({ ...check, kind: "health" as const }),
	};
	const isDenied = ({ outcome }: EvidenceDecision) => outcome === "denied";
	const steps = [
		...run.decisions.filter((each) => !isDenied(each)).map(step.decision),
		...run.health.flatMap((check, index) => [
			...run.routes.slice(index, index + 1).map(step.route),
			...(fault && !check.healthy
				? [
						{
							atMs: fault.atMs,
							recoveryMs: fault.recoveryMs,
							kind: "fault" as const,
						},
					]
				: []),
			step.health(check),
		]),
		...run.decisions.filter(isDenied).map(step.decision),
		...(firstRefusal && lastRefusal
			? [
					{
						...firstRefusal,
						untilMs: lastRefusal.atMs,
						refused: run.refusals.length,
						kind: "refusal" as const,
					},
				]
			: []),
	].sort((left, right) => left.atMs - right.atMs);
	return {
		startedAt: run.startedAt,
		approval: run.approval,
		totals: run.totals,
		stages: stages.flatMap((stage) => {
			const requests = run.requests.filter(
				(request) => request.stage === stage,
			);
			return requests.length === 0
				? []
				: [{ stage, ...summarizeRequests(requests) }];
		}),
		steps,
	};
}

export function replayCheckoutEvidence(text: string) {
	if (text.length > evidenceByteLimit)
		throw new RangeError("Checkout evidence is too large");
	const { budget, recovery, ...source } = parseCheckoutEvidence(
		JSON.parse(text),
	);
	const savings = source.minSavingsToSwitchMicros;
	requireMatch(
		replayRun(budget, savings) === "reapplied" && budget.totals.failed === 0,
		"budget run",
	);
	requireMatch(
		replayRun(recovery.run, savings) === "rolled-back",
		"recovery run",
	);
	replayFault(recovery.run, recovery.fault);
	return {
		mode: "offline-replay",
		...source,
		runDate: budget.startedAt.slice(0, 10),
		budget: describeRun(budget),
		recovery: {
			fault: recovery.fault,
			...describeRun(recovery.run, recovery.fault),
		},
	} as const;
}

export type CheckoutReplay = ReturnType<typeof replayCheckoutEvidence>;
