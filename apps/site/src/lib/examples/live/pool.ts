import {
	mergeBudgetPolicy,
	resolveDeployPlan,
	type SparseBudgetPolicy,
} from "../policy-planner.js";
import { PROVIDERS, type Provider, providers } from "./types.js";

export type Place = "browser" | Provider;
export const places: readonly Place[] = ["browser", ...providers];
export function isPlace(value: string | undefined): value is Place {
	return places.some((place) => place === value);
}
export const placeLabel = (place: Place) =>
	place === "browser" ? "This browser" : PROVIDERS[place].label;

const everywhere = {
	id: "all",
	title: "Run everywhere",
	detail: "Put a copy on every target that’s ready.",
	policy: { redundancy: "mirror" },
} as const;
export const poolRules = [
	everywhere,
	{
		id: "standby",
		title: "Primary and standby",
		detail: "Run here and keep one cloud copy as a backup.",
		policy: { redundancy: "active-passive" },
	},
	{
		id: "single",
		title: "One target at a time",
		detail: "Use the first cloud that’s ready. Fall back to this browser.",
		policy: { redundancy: "none", preferLocal: false },
	},
	{
		id: "private",
		title: "Keep it on this device",
		detail: "Only use this browser. Block every cloud.",
		policy: { redundancy: "none", resourcePool: ["local"] },
	},
] as const satisfies readonly {
	id: string;
	title: string;
	detail: string;
	policy: SparseBudgetPolicy;
}[];
export type PoolRule = (typeof poolRules)[number]["id"];
export const poolRule = (id: string | null | undefined) =>
	poolRules.find((rule) => rule.id === id) ?? everywhere;

export interface PoolState {
	readonly notReady: ReadonlySet<Place>;
	readonly local: boolean;
	readonly companion: boolean;
	readonly excluded: ReadonlySet<Place>;
	readonly keys: ReadonlyMap<Provider, string>;
	readonly failed: ReadonlySet<Place>;
}

export function holdReason(place: Place, state: PoolState) {
	if (state.notReady.has(place)) return "Not ready";
	if (state.excluded.has(place)) return "Off";
	if (state.failed.has(place)) return "Failed";
	if (place === "browser") return state.local ? undefined : "Unsupported";
	if (state.keys.has(place)) return undefined;
	if (!PROVIDERS[place].anonymous) return "Add token";
	return place === "cloudflare" && !state.companion ? "Set up" : undefined;
}

export function planPool(
	pool: readonly Place[],
	rule: PoolRule,
	state: PoolState,
) {
	const targets = pool.map((place) => {
		return {
			id: place === "browser" ? "browser-wasm" : place,
			place,
			yardId: `yard-${place}`,
			providerId: place,
			resourceClass:
				place === "browser"
					? ("local" as const)
					: ("anonymous-remote" as const),
			canHostNow: holdReason(place, state) === undefined,
			estimatedMonthlySpendUsd: 0,
		};
	});
	const reasons = new Map(
		targets.map(({ id, place }) => [id, holdReason(place, state)]),
	);
	const { policy } = poolRule(rule);
	const plan = resolveDeployPlan(
		targets,
		mergeBudgetPolicy({
			...policy,
			maxReplicas: pool.length,
		}),
	);
	const placeOf = new Map(targets.map(({ id, place }) => [id, place]));
	const find = (id: string) => placeOf.get(id) ?? "browser";
	return {
		provision: plan.provision.map(({ target, role }) => ({
			place: find(target.id),
			role,
		})),
		skipped: new Map(
			plan.skipped.map(({ target, reason }) => [
				find(target.id),
				reason === "cannot-host"
					? (reasons.get(target.id) ?? "Unavailable")
					: reason === "over-replica-budget"
						? "Next in line"
						: "Blocked",
			]),
		),
	};
}
export type PoolPlan = ReturnType<typeof planPool>;

export async function deployPool(
	plan: () => PoolPlan,
	deploy: (place: Place) => Promise<void>,
	fail: (place: Place, error: Error) => void,
) {
	const done = new Set<Place>();
	for (;;) {
		const next = plan().provision.find(({ place }) => !done.has(place));
		if (!next) return [...done];
		try {
			await deploy(next.place);
			done.add(next.place);
		} catch (error) {
			fail(next.place, error instanceof Error ? error : new Error("Failed."));
		}
	}
}
