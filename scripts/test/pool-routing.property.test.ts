import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	choosePool,
	drawFor,
	eligiblePools,
	HOSTED_FALLBACK_RUNNER,
	normalizeRouteRequest,
	type PoolHealthState,
	type PoolObservation,
	poolStanding,
	ticketFor,
} from "../ci/pool-routing.mts";
import { pickEqualCapacityPool, trafficSample } from "../ci/route-runner.mts";

const SEED = 2303;
const RUNS = 400;
const OBSERVATIONS = [
	"healthy",
	"unproven-idle",
	"degraded-in",
	"unproven-in",
	"degraded-out",
	"unproven-out",
	"down",
] as const;
type Obs = (typeof OBSERVATIONS)[number];
const FLEET = ["agent37", "boat", "box", "hobo-trunk"] as const;
const CAP = 4;

type ModelState = {
	obs: Record<string, Obs>;
	free: Record<string, number>;
	running: Record<string, number>;
};

const specStanding = (obs: Obs) =>
	obs === "healthy" || obs === "unproven-idle"
		? "proven"
		: obs === "degraded-in"
			? "probational"
			: "excluded";

const priceOf = (label: string): "free" | "prepaid" =>
	label === "agent37" || label === "boat" || label.charCodeAt(0) % 2 === 1
		? "prepaid"
		: "free";

function observation(
	label: string,
	obs: Obs,
	freeSlots: number,
): PoolObservation {
	const base = {
		id: `pool:${label}`,
		label,
		tier: "fleet",
		freeSlots,
		reason: label,
		priceClass: priceOf(label),
	};
	const health = {
		healthy: "healthy",
		"unproven-idle": "unproven",
		"degraded-in": "degraded",
		"unproven-in": "unproven",
		"degraded-out": "degraded",
		"unproven-out": "unproven",
		down: "down",
	} as const satisfies Record<Obs, PoolHealthState>;
	const share = obs.startsWith("degraded")
		? 0.5
		: obs.startsWith("unproven")
			? 0.25
			: obs === "healthy"
				? 1
				: 0;
	return {
		...base,
		health: health[obs],
		idleOnPage: obs === "unproven-idle" ? Math.max(1, freeSlots) : 0,
		trafficShare: share,
		sample: obs.endsWith("-out") ? 0.9 : 0.1,
	};
}

const cheapestClass = (state: ModelState, order: readonly string[]) =>
	order.some(
		(p) =>
			priceOf(p) === "free" &&
			specStanding(state.obs[p] ?? "down") !== "excluded" &&
			(state.free[p] ?? 0) > 0,
	)
		? "free"
		: "prepaid";

const slotsIn = (state: ModelState, order: readonly string[], tier: string) =>
	order.reduce(
		(sum, p) =>
			sum +
			(specStanding(state.obs[p] ?? "down") === tier &&
			priceOf(p) === cheapestClass(state, order)
				? (state.free[p] ?? 0)
				: 0),
		0,
	);

const specTier = (state: ModelState, order: readonly string[]) =>
	slotsIn(state, order, "proven") > 0 ? "proven" : "probational";

const weight = (state: ModelState, order: readonly string[], pool: string) =>
	specStanding(state.obs[pool] ?? "down") === specTier(state, order) &&
	priceOf(pool) === cheapestClass(state, order) &&
	(state.free[pool] ?? 0) > 0
		? (state.free[pool] ?? 0)
		: 0;

const modelTotal = (state: ModelState, order: readonly string[]) =>
	order.reduce((sum, pool) => sum + weight(state, order, pool), 0);

function modelChoose(
	state: ModelState,
	order: readonly string[],
	ticket: number,
): string {
	const prefix = (k: number): number =>
		k === 0 ? 0 : prefix(k - 1) + weight(state, order, order[k - 1] ?? "");
	if (prefix(order.length) === 0) return "hosted";
	for (let k = 1; k <= order.length; k += 1)
		if (ticket < prefix(k)) return order[k - 1] ?? "hosted";
	throw new Error(`ticket ${ticket} outside ${prefix(order.length)}`);
}

const observe = (state: ModelState): PoolObservation[] =>
	Object.keys(state.obs).map((label) =>
		observation(label, state.obs[label] ?? "down", state.free[label] ?? 0),
	);

const drawForTicket = (ticket: number, total: number) => (ticket + 0.5) / total;

const engineOutcome = (state: ModelState, draw: number) => {
	const choice = choosePool(observe(state), draw);
	return choice.kind === "pool" ? choice.pool.label : "hosted";
};

const stateArb = (labels: readonly string[]) =>
	fc
		.tuple(
			fc.array(fc.constantFrom(...OBSERVATIONS), {
				minLength: labels.length,
				maxLength: labels.length,
			}),
			fc.array(fc.integer({ min: 0, max: CAP }), {
				minLength: labels.length,
				maxLength: labels.length,
			}),
		)
		.map(([obs, free]) => ({
			obs: Object.fromEntries(
				labels.map((l, i) => [l, obs[i] ?? "down"]),
			) as Record<string, Obs>,
			free: Object.fromEntries(labels.map((l, i) => [l, free[i] ?? 0])),
			running: Object.fromEntries(labels.map((l) => [l, 0])),
		}));

function assertModelInvariants(state: ModelState, order: readonly string[]) {
	const total = modelTotal(state, order);
	const tickets = total === 0 ? [0] : [...Array(total).keys()];
	const capacity =
		slotsIn(state, order, "proven") + slotsIn(state, order, "probational") > 0;
	const provenCapacity = slotsIn(state, order, "proven") > 0;
	const counts = new Map<string, number>();
	for (const ticket of tickets) {
		const out = engineOutcome(
			state,
			total === 0 ? 0 : drawForTicket(ticket, total),
		);
		assert.equal(out, modelChoose(state, order, ticket), `ticket ${ticket}`);
		if (out === "hosted") {
			assert.ok(!capacity, "HostedOnlyWhenNoCapacity");
			continue;
		}
		assert.ok(capacity, "SelfHostedWhenCapacity");
		const standing = specStanding(state.obs[out] ?? "down");
		assert.notEqual(standing, "excluded", "NeverExcluded");
		assert.equal(priceOf(out), cheapestClass(state, order), "PriceClassKept");
		if (provenCapacity) assert.equal(standing, "proven", "ProvenFirst");
		assert.ok((state.free[out] ?? 0) > 0, "PickedFreeSlot");
		counts.set(out, (counts.get(out) ?? 0) + 1);
	}
	if (total > 0)
		for (const pool of order)
			assert.equal(
				counts.get(pool) ?? 0,
				weight(state, order, pool),
				`ProportionalShare for ${pool}`,
			);
}

describe("pool-routing engine conforms to PoolRouting.tla", () => {
	it("matches the model's choice for every observation and draw", () => {
		fc.assert(
			fc.property(
				fc
					.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/u), {
						minLength: 1,
						maxLength: 8,
					})
					.chain((labels) =>
						fc.tuple(
							fc.constant(labels),
							stateArb(labels),
							fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
						),
					),
				([labels, state, draw]) => {
					const order = [...labels].sort();
					const total = modelTotal(state, order);
					const out = engineOutcome(state, draw);
					const want =
						total === 0
							? "hosted"
							: modelChoose(state, order, ticketFor(draw, total));
					assert.equal(out, want);
				},
			),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("satisfies every model invariant for every ticket, in every state", () => {
		fc.assert(
			fc.property(stateArb(FLEET), (state) =>
				assertModelInvariants(state, FLEET),
			),
			{ seed: SEED + 1, numRuns: RUNS },
		);
	});

	it("follows the model across flips, capacity changes, finishes and picks", () => {
		const step = fc.oneof(
			fc.record({
				kind: fc.constant("flip" as const),
				pool: fc.constantFrom(...FLEET),
				obs: fc.constantFrom(...OBSERVATIONS),
			}),
			fc.record({
				kind: fc.constant("change" as const),
				pool: fc.constantFrom(...FLEET),
				slots: fc.integer({ min: 0, max: CAP }),
			}),
			fc.record({
				kind: fc.constant("finish" as const),
				pool: fc.constantFrom(...FLEET),
			}),
			fc.record({
				kind: fc.constant("pick" as const),
				mode: fc.constantFrom("auto", "boat"),
				draw: fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
			}),
		);
		fc.assert(
			fc.property(
				fc.array(fc.constantFrom(...OBSERVATIONS), {
					minLength: 4,
					maxLength: 4,
				}),
				fc.array(step, { maxLength: 60 }),
				(initial, steps) => {
					const state: ModelState = {
						obs: Object.fromEntries(
							FLEET.map((p, i) => [p, initial[i] ?? "down"]),
						) as Record<string, Obs>,
						free: Object.fromEntries(FLEET.map((p) => [p, 0])),
						running: Object.fromEntries(FLEET.map((p) => [p, 0])),
					};
					for (const action of steps) {
						if (action.kind === "flip") state.obs[action.pool] = action.obs;
						else if (action.kind === "change")
							state.free[action.pool] = Math.min(
								action.slots,
								CAP - (state.running[action.pool] ?? 0),
							);
						else if (action.kind === "finish") {
							if ((state.running[action.pool] ?? 0) > 0) {
								state.running[action.pool] =
									(state.running[action.pool] ?? 0) - 1;
								state.free[action.pool] = (state.free[action.pool] ?? 0) + 1;
							}
						} else {
							assert.equal(
								normalizeRouteRequest(action.mode),
								"auto",
								"BoatIsAuto",
							);
							const out = engineOutcome(state, action.draw);
							const total = modelTotal(state, FLEET);
							assert.equal(
								out,
								total === 0
									? "hosted"
									: modelChoose(state, FLEET, ticketFor(action.draw, total)),
							);
							if (out !== "hosted") {
								state.free[out] = (state.free[out] ?? 0) - 1;
								state.running[out] = (state.running[out] ?? 0) + 1;
							}
						}
						for (const pool of FLEET) {
							assert.ok((state.free[pool] ?? 0) >= 0, "WithinCapacity");
							assert.ok(
								(state.free[pool] ?? 0) + (state.running[pool] ?? 0) <= CAP,
								"WithinCapacity",
							);
						}
						assertModelInvariants(state, FLEET);
					}
				},
			),
			{ seed: SEED + 2, numRuns: 150 },
		);
	});

	it("routes a pin or dispatch of boat exactly as auto", () => {
		assert.equal(normalizeRouteRequest("boat"), "auto");
		for (const mode of ["auto", "fleet", "local", "github"] as const)
			assert.equal(normalizeRouteRequest(mode), mode);
	});

	it("never counts a malformed slot count", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(
						Number.NaN,
						Number.POSITIVE_INFINITY,
						Number.NEGATIVE_INFINITY,
						-1,
						0.5,
						2 ** 53,
					),
					fc.double({ noNaN: false }),
				),
				fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
				(slots, draw) => {
					fc.pre(!(Number.isSafeInteger(slots) && slots > 0));
					const choice = choosePool(
						[
							{
								id: "bad",
								label: "bad",
								tier: "fleet",
								health: "healthy",
								freeSlots: slots,
								reason: "",
							},
							{
								id: "ok",
								label: "ok",
								tier: "fleet",
								health: "healthy",
								freeSlots: 1,
								reason: "",
							},
						],
						draw,
					);
					assert.equal(choice.kind, "pool");
					if (choice.kind === "pool") assert.equal(choice.pool.label, "ok");
				},
			),
			{ seed: SEED + 3, numRuns: RUNS },
		);
	});

	it("counts a label observed twice once, at its worst health and fewest slots", () => {
		fc.assert(
			fc.property(
				fc.constantFrom<PoolHealthState>(
					"healthy",
					"degraded",
					"unproven",
					"down",
				),
				fc.constantFrom<PoolHealthState>(
					"healthy",
					"degraded",
					"unproven",
					"down",
				),
				fc.integer({ min: 0, max: 6 }),
				fc.integer({ min: 0, max: 6 }),
				(h1, h2, f1, f2) => {
					const eligible = eligiblePools([
						{
							id: "integration:boat",
							label: "boat",
							tier: "boat",
							health: h1,
							freeSlots: f1,
							reason: "",
						},
						{
							id: "fleet:boat",
							label: "boat",
							tier: "fleet",
							health: h2,
							freeSlots: f2,
							reason: "",
						},
						{
							id: "fleet:hobo-trunk",
							label: "hobo-trunk",
							tier: "fleet",
							health: "healthy",
							freeSlots: 1,
							reason: "",
						},
					]);
					const boat = eligible.filter((pool) => pool.label === "boat");
					assert.ok(boat.length <= 1);
					if (h1 === "healthy" && h2 === "healthy" && Math.min(f1, f2) > 0)
						assert.equal(boat[0]?.freeSlots, Math.min(f1, f2));
					else assert.equal(boat.length, 0);
				},
			),
			{ seed: SEED + 4, numRuns: RUNS },
		);
	});

	it("buys a ticket inside the total for every float draw, at the edges too", () => {
		const edges = [0, Number.MIN_VALUE, 0.5, 1 - 2 ** -53, 1 - 2 ** -52];
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(...edges),
					fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
				),
				fc.oneof(
					fc.integer({ min: 1, max: 64 }),
					fc.constantFrom(2 ** 31, 2 ** 52, Number.MAX_SAFE_INTEGER),
				),
				(draw, total) => {
					const ticket = ticketFor(draw, total);
					assert.ok(
						Number.isSafeInteger(ticket) && ticket >= 0 && ticket < total,
					);
				},
			),
			{ seed: SEED + 5, numRuns: RUNS },
		);
		for (const bad of [-0.1, 1, Number.NaN, Number.POSITIVE_INFINITY])
			assert.throws(() => ticketFor(bad, 3), RangeError);
	});

	it("draws in [0, 1), deterministically per run, the same as route-runner's sample", () => {
		fc.assert(
			fc.property(fc.string(), (runId) => {
				const draw = drawFor(runId);
				assert.ok(draw >= 0 && draw < 1);
				assert.equal(draw, drawFor(runId));
				assert.equal(draw, trafficSample(runId, "equal-capacity"));
			}),
			{ seed: SEED + 6, numRuns: RUNS },
		);
	});

	it("keeps the adapter's equal-capacity pick on the engine", () => {
		fc.assert(
			fc.property(stateArb(FLEET), fc.string(), (state, runId) => {
				const healthyPools = FLEET.filter(
					(p) => specStanding(state.obs[p] ?? "down") === "proven",
				).map((label) => ({
					id: label,
					label,
					tier: "fleet" as const,
					freeSlots: state.free[label] ?? 0,
					reason: label,
					priceClass: priceOf(label),
				}));
				const picked = pickEqualCapacityPool(healthyPools, runId);
				const provenOnly: ModelState = {
					...state,
					obs: Object.fromEntries(
						FLEET.map((p) => [
							p,
							specStanding(state.obs[p] ?? "down") === "proven"
								? "healthy"
								: "down",
						]),
					) as Record<string, Obs>,
				};
				assert.equal(
					picked?.label ?? "hosted",
					engineOutcome(provenOnly, drawFor(runId)),
				);
			}),
			{ seed: SEED + 7, numRuns: RUNS },
		);
	});

	it("spreads real run ids across pools close to their free-slot shares (statistical, not proven)", () => {
		const state: ModelState = {
			obs: {
				hobo: "healthy",
				"hobo-local-host": "healthy",
				box: "unproven-idle",
				"hobo-trunk": "healthy",
			},
			free: { hobo: 1, "hobo-local-host": 2, box: 3, "hobo-trunk": 4 },
			running: { hobo: 0, "hobo-local-host": 0, box: 0, "hobo-trunk": 0 },
		};
		const runs = 20_000;
		const counts = new Map<string, number>();
		for (let index = 0; index < runs; index += 1) {
			const out = engineOutcome(state, drawFor(String(47_000_000_000 + index)));
			counts.set(out, (counts.get(out) ?? 0) + 1);
		}
		for (const [pool, share] of [
			["hobo", 0.1],
			["hobo-local-host", 0.2],
			["box", 0.3],
			["hobo-trunk", 0.4],
		] as const) {
			const observed = (counts.get(pool) ?? 0) / runs;
			assert.ok(
				Math.abs(observed - share) < 0.02,
				`${pool}: ${observed} vs ${share}`,
			);
		}
		assert.equal(counts.get("hosted"), undefined);
	});

	it("proves a quiet pool by an idle registered runner, never admits a down pool or a quiet pool with no runner listed", () => {
		fc.assert(
			fc.property(
				fc.constantFrom<PoolHealthState>(
					"healthy",
					"degraded",
					"unproven",
					"down",
				),
				fc.integer({ min: 0, max: 5 }),
				fc.double({ min: 0, max: 1, noNaN: true }),
				fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
				(health, idleOnPage, trafficShare, sample) => {
					const standing = poolStanding({
						health,
						idleOnPage,
						trafficShare,
						sample,
					});
					if (health === "down") assert.equal(standing, "excluded");
					else if (
						health === "healthy" ||
						(health === "unproven" && idleOnPage > 0)
					)
						assert.equal(standing, "proven");
					else if (health === "unproven") assert.equal(standing, "excluded");
					else
						assert.equal(
							standing,
							sample < trafficShare ? "probational" : "excluded",
						);
				},
			),
			{ seed: SEED + 8, numRuns: RUNS },
		);
	});

	it("replays every TLC counterexample of the mutated models against the engine", () => {
		const fixture = JSON.parse(
			readFileSync(
				new URL(
					"./fixtures/pool-routing-counterexamples.json",
					import.meta.url,
				),
				"utf8",
			),
		) as { mutation: string; violated: string; state: ModelState }[];
		assert.ok(
			fixture.length >= 10,
			"every model mutation has a recorded counterexample",
		);
		for (const entry of fixture) {
			const order = Object.keys(entry.state.obs).sort();
			assertModelInvariants(entry.state, order);
			for (const pool of order) {
				assert.ok((entry.state.running[pool] ?? 0) >= 0);
			}
		}
		assert.equal(HOSTED_FALLBACK_RUNNER, "ubuntu-24.04");
	});
});
