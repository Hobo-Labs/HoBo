import type {
	FleetDecision,
	FleetRoute,
} from "@hobo/economics-backend-routing";
import {
	admitFleetTransition,
	type Network,
	parseNetwork,
	quoteNetwork,
	route,
} from "@hobo/economics-backend-routing/network";
import {
	type ComparisonRequest,
	compareDecimal,
	parseComparisonRequest,
	parseDecimal,
} from "@hobo/economics-calculator";

export type RoutingObservation = {
	revision: number;
	network: Network;
	pricing: ComparisonRequest;
	expires: number;
	fleet?: FleetDecision | FleetRoute;
};
type Stamp = { revision: number; observed: number };
type Commit = (
	message:
		| (Stamp & { kind: "hold" })
		| (Stamp & { kind: "reserve"; evidence: string })
		| { kind: "settle"; revision: number; evidence: string; success: boolean },
) => Promise<void>;
type Solution = Extract<
	ReturnType<typeof route>,
	{ status: "optimal" | "feasible" }
>["plan"];
export type RoutingAction = {
	fleetId: string;
	revision: number;
	evidence: string;
	expires: number;
	currency: string;
	network: Network;
	plan: Solution;
	fleet?: FleetDecision | FleetRoute;
};
export type RoutingReceipt = {
	revision: number;
	evidence: string;
	outcome: "applied" | "refused" | "submitted";
};
export type RoutingPorts = {
	journal: (fleetId: string) => Commit;
	now: () => number;
	apply: (action: RoutingAction) => Promise<RoutingReceipt>;
};

function parsePricedObservation(
	observation: RoutingObservation,
	currency: string,
) {
	const { revision, expires, fleet } = observation;
	if (
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		!Number.isSafeInteger(expires)
	)
		throw new RangeError("invalid routing revision or expiration");
	const network = parseNetwork(observation.network);
	const pricing = parseComparisonRequest(observation.pricing);
	if (
		pricing.at !== network.now ||
		pricing.offers.some((o) => o.currency !== currency)
	)
		throw new RangeError("inconsistent quote time or currency");
	if (pricing.budget !== undefined) {
		const budget = parseDecimal(pricing.budget);
		if (
			!budget ||
			compareDecimal(budget, {
				coefficient: BigInt(network.budgetMicros),
				scale: 6,
			}) !== 0
		)
			throw new RangeError("inconsistent budget");
	}
	if (network.resources.length !== pricing.offers.length)
		throw new RangeError("price every reservation");
	return { network: quoteNetwork(network, pricing), revision, expires, fleet };
}

export function routingActor(
	fleetId: string,
	currency: string,
	ports: RoutingPorts,
) {
	if (!fleetId || !currency) throw new RangeError("missing routing scope");
	const commit = ports.journal(fleetId);
	let tail = Promise.resolve();
	async function processObservation(signal: RoutingObservation) {
		const { network, revision, expires, fleet } = parsePricedObservation(
			signal,
			currency,
		);
		const stamp = { revision, observed: network.now };
		const validUntil = network.resources.reduce(
			(until, r) => Math.min(until, r.observedAt + network.maxAge + 1),
			expires,
		);
		function current(lower: number) {
			const now = ports.now();
			return Number.isSafeInteger(now) && lower <= now && now < validUntil
				? now
				: undefined;
		}
		const decision = route(network);
		async function hold(reason: string) {
			await commit({ ...stamp, kind: "hold" });
			return { status: "held", reason, decision } as const;
		}
		if (decision.status !== "optimal") return hold(decision.status);
		const checked = current(network.now);
		if (checked === undefined) return hold("expired");
		if (
			network.demands.some((d) => d.writer) &&
			(!fleet || !("writer" in fleet))
		)
			return hold("writer requires fenced transition");
		if (
			fleet &&
			(network.demands.length !== 1 || !admitFleetTransition(network, fleet))
		)
			return hold("fleet veto");
		const plan = decision.plan;
		const evidence = JSON.stringify([
			fleetId,
			revision,
			network.now,
			validUntil,
			currency,
			network.budgetMicros,
			plan,
			network.demands.map((d) => [
				d.id,
				d.incumbent,
				d.writer,
				d.epoch,
				d.paths.map((p) => [p.id, p.hops, p.epoch]),
			]),
		]);
		await commit({ ...stamp, kind: "reserve", evidence });
		if (current(checked) === undefined) {
			await commit({ kind: "settle", revision, evidence, success: false });
			return {
				status: "held",
				reason: "expired before apply",
				decision,
			} as const;
		}
		const action: RoutingAction = {
			fleetId,
			revision,
			evidence,
			expires: validUntil,
			currency,
			network,
			plan,
		};
		if (fleet) action.fleet = fleet;
		const receipt = await ports.apply(structuredClone(action));
		if (
			receipt.revision !== revision ||
			receipt.evidence !== evidence ||
			(receipt.outcome !== "applied" &&
				receipt.outcome !== "refused" &&
				receipt.outcome !== "submitted")
		)
			throw new Error("unmatched routing receipt");
		if (receipt.outcome === "submitted")
			return { status: "pending", revision, evidence, decision } as const;
		const success = receipt.outcome === "applied";
		await commit({ kind: "settle", revision, evidence, success });
		return { status: receipt.outcome, decision } as const;
	}
	return {
		receive(input: RoutingObservation) {
			const signal = structuredClone(input);
			const result = tail.then(() => processObservation(signal));
			tail = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		},
	};
}
