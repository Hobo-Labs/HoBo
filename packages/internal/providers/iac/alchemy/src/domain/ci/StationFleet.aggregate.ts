import * as Domain from "@alchemy.run/domain";
import { compareCodeUnits, type Ordering } from "@hobo/core/order";
import * as Schema from "effect/Schema";
import {
	JobDispatchId,
	JobRequirements,
	NonEmptyReason,
	NonNegativeCount,
	NonNegativeMicros,
	PayerId,
	PoolRole,
	PositiveConcurrency,
	RunnerLabel,
	RunnerPoolHealth,
	RunnerPoolId,
	RunnerPoolSpec,
	RunnerTier,
	SlotId,
	StationId,
} from "./ids.js";

export class NoEligibleRunnerPool extends Domain.Rejection(
	"NoEligibleRunnerPool",
	{
		reasons: Schema.Array(NonEmptyReason),
	},
) {}

export class BudgetCeilingExceeded extends Domain.Rejection(
	"BudgetCeilingExceeded",
	{
		exposureMicros: NonNegativeMicros,
		requestedMicros: NonNegativeMicros,
		ceilingMicros: NonNegativeMicros,
	},
) {}

export class BudgetCeilingBelowExposure extends Domain.Rejection(
	"BudgetCeilingBelowExposure",
	{
		exposureMicros: NonNegativeMicros,
		ceilingMicros: NonNegativeMicros,
	},
) {}

export class DuplicateJobReservation extends Domain.Rejection(
	"DuplicateJobReservation",
	{
		jobId: JobDispatchId,
		existingSlotId: SlotId,
	},
) {}

export class UnknownRunnerPool extends Domain.Rejection("UnknownRunnerPool", {
	poolId: RunnerPoolId,
}) {}

export class StationBudgetConfigured extends Domain.Event(
	"StationBudgetConfigured",
	{
		ceilingMicros: Schema.NullOr(NonNegativeMicros),
	},
) {}

export class RunnerPoolRegistered extends Domain.Event("RunnerPoolRegistered", {
	spec: RunnerPoolSpec,
}) {}

export class RunnerPoolHealthChanged extends Domain.Event(
	"RunnerPoolHealthChanged",
	{
		poolId: RunnerPoolId,
		health: RunnerPoolHealth,
		enabled: Schema.Boolean,
	},
) {}

export class BalancedSlotReserved extends Domain.Event("BalancedSlotReserved", {
	slotId: SlotId,
	jobId: JobDispatchId,
	poolId: RunnerPoolId,
	tier: RunnerTier,
	runnerLabel: RunnerLabel,
	payer: PayerId,
	reservedMicros: NonNegativeMicros,
}) {}

export class BalancedSlotReleased extends Domain.Event("BalancedSlotReleased", {
	slotId: SlotId,
	jobId: JobDispatchId,
	poolId: RunnerPoolId,
	payer: PayerId,
	reservedMicros: NonNegativeMicros,
	settledMicros: NonNegativeMicros,
}) {}

export class BalancedSlotReleaseSkipped extends Domain.Event(
	"BalancedSlotReleaseSkipped",
	{
		slotId: SlotId,
		reason: NonEmptyReason,
	},
) {}

export class ConfigureStationBudget extends Domain.Command(
	"ConfigureStationBudget",
	{
		input: {
			aggregateId: StationId,
			ceilingMicros: Schema.NullOr(NonNegativeMicros),
		},
		events: [StationBudgetConfigured],
		rejects: [BudgetCeilingBelowExposure],
	},
	{ description: "Set or clear the hard spend ceiling for a CI station." },
) {}

export class RegisterRunnerPool extends Domain.Command(
	"RegisterRunnerPool",
	{
		input: { aggregateId: StationId, spec: RunnerPoolSpec },
		events: [RunnerPoolRegistered],
		rejects: [],
	},
	{
		description: "Register a runner pool on a CI station.",
	},
) {}

export class SetRunnerPoolHealth extends Domain.Command(
	"SetRunnerPoolHealth",
	{
		input: {
			aggregateId: StationId,
			poolId: RunnerPoolId,
			health: RunnerPoolHealth,
			enabled: Schema.Boolean,
		},
		events: [RunnerPoolHealthChanged],
		rejects: [UnknownRunnerPool],
	},
	{ description: "Update health and enabled status of a runner pool." },
) {}

export class ReserveBalancedSlot extends Domain.Command(
	"ReserveBalancedSlot",
	{
		input: {
			aggregateId: StationId,
			jobId: JobDispatchId,
			requirements: JobRequirements,
			excludedPoolIds: Schema.Array(RunnerPoolId),
		},
		events: [BalancedSlotReserved],
		rejects: [
			NoEligibleRunnerPool,
			BudgetCeilingExceeded,
			DuplicateJobReservation,
		],
		reply: {
			slotId: SlotId,
			poolId: RunnerPoolId,
			tier: RunnerTier,
			runnerLabel: RunnerLabel,
			reservedMicros: NonNegativeMicros,
		},
	},
	{
		description:
			"Atomically balance and reserve a runner slot across the station’s configured pools within budget.",
	},
) {}

export class ReleaseBalancedSlot extends Domain.Command(
	"ReleaseBalancedSlot",
	{
		input: {
			aggregateId: StationId,
			slotId: SlotId,
			settledMicros: NonNegativeMicros,
		},
		events: [BalancedSlotReleased, BalancedSlotReleaseSkipped],
		rejects: [],
	},
	{
		description:
			"Release a previously reserved runner slot and reconcile settled spend.",
	},
) {}

const PoolEntry = Schema.Struct({
	priority: Schema.optional(Schema.Int),
	poolId: RunnerPoolId,
	tier: RunnerTier,
	role: PoolRole,
	runnerLabel: RunnerLabel,
	concurrency: PositiveConcurrency,
	activeJobs: NonNegativeCount,
	costPerMinuteMicros: NonNegativeMicros,
	payer: PayerId,
	payerBudgetMicros: Schema.NullOr(NonNegativeMicros),
	isolated: Schema.Boolean,
	docker: Schema.Boolean,
	publicRepositories: Schema.Boolean,
	health: RunnerPoolHealth,
	enabled: Schema.Boolean,
});
type PoolEntry = typeof PoolEntry.Type;

const ActiveReservation = Schema.Struct({
	slotId: SlotId,
	jobId: JobDispatchId,
	poolId: RunnerPoolId,
	tier: RunnerTier,
	runnerLabel: RunnerLabel,
	payer: PayerId,
	reservedMicros: NonNegativeMicros,
});

const PayerExposureEntry = Schema.Struct({
	payer: PayerId,
	exposureMicros: NonNegativeMicros,
});

export const StationFleetState = Schema.Struct({
	ceilingMicros: Schema.NullOr(NonNegativeMicros),
	exposureMicros: NonNegativeMicros,
	nextSlotSeq: NonNegativeCount,
	pools: Schema.Array(PoolEntry),
	payerExposure: Schema.Array(PayerExposureEntry),
	reservations: Schema.Array(ActiveReservation),
});
export type StationFleetState = typeof StationFleetState.Type;

const ZERO_MICROS = NonNegativeMicros.make(0);
const ZERO_COUNT = NonNegativeCount.make(0);

const ROLE_PRIORITY = {
	primary: 0,
	overflow: 1,
	"last-resort": 2,
} as const satisfies Record<PoolRole, number>;

function toNonNegativeMicros(value: number): NonNegativeMicros {
	return NonNegativeMicros.make(Math.max(0, value));
}

function toNonNegativeCount(value: number): NonNegativeCount {
	return NonNegativeCount.make(Math.max(0, value));
}

function isNonNegativeMicros(value: number): value is NonNegativeMicros {
	return (
		Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
	);
}

function indexPayers(entries: StationFleetState["payerExposure"]) {
	const index = new Map<PayerId, NonNegativeMicros>();
	for (const entry of entries)
		if (!index.has(entry.payer)) index.set(entry.payer, entry.exposureMicros);
	return index;
}

function payerExposureFor(
	state: StationFleetState,
	payer: PayerId,
): NonNegativeMicros {
	return (
		state.payerExposure.find((entry) => entry.payer === payer)
			?.exposureMicros ?? ZERO_MICROS
	);
}

function updatePayerExposure(
	entries: readonly {
		readonly payer: PayerId;
		readonly exposureMicros: NonNegativeMicros;
	}[],
	payer: PayerId,
	deltaMicros: number,
): Array<{ payer: PayerId; exposureMicros: NonNegativeMicros }> {
	const existing = entries.find((entry) => entry.payer === payer);
	if (!existing) {
		return [
			...entries.map((entry) => ({
				payer: entry.payer,
				exposureMicros: entry.exposureMicros,
			})),
			{ payer, exposureMicros: toNonNegativeMicros(deltaMicros) },
		];
	}
	return entries.map((entry) =>
		entry.payer === payer
			? {
					payer: entry.payer,
					exposureMicros: toNonNegativeMicros(
						entry.exposureMicros + deltaMicros,
					),
				}
			: { payer: entry.payer, exposureMicros: entry.exposureMicros },
	);
}

function utilizationRatio(pool: PoolEntry): number {
	return pool.activeJobs / pool.concurrency;
}

type FleetPool = StationFleetState["pools"][number];

export interface PoolCandidate {
	readonly pool: FleetPool;
	readonly costMicros: NonNegativeMicros;
}

export function compareCandidates(
	left: PoolCandidate,
	right: PoolCandidate,
): Ordering {
	const leftRole = ROLE_PRIORITY[left.pool.role];
	const rightRole = ROLE_PRIORITY[right.pool.role];
	if (leftRole !== rightRole) return leftRole < rightRole ? -1 : 1;
	const leftLoad = utilizationRatio(left.pool);
	const rightLoad = utilizationRatio(right.pool);
	if (leftLoad !== rightLoad) return leftLoad < rightLoad ? -1 : 1;
	if (left.costMicros !== right.costMicros)
		return left.costMicros < right.costMicros ? -1 : 1;
	const leftPriority = left.pool.priority ?? 0;
	const rightPriority = right.pool.priority ?? 0;
	if (leftPriority !== rightPriority)
		return leftPriority < rightPriority ? -1 : 1;
	return compareCodeUnits(left.pool.poolId, right.pool.poolId);
}

export const stationUniqueSlots = (
	reservations: StationFleetState["reservations"],
): boolean =>
	new Set(reservations.map((item) => item.slotId)).size === reservations.length;

export const stationUniquePools = (
	pools: StationFleetState["pools"],
): boolean => new Set(pools.map((pool) => pool.poolId)).size === pools.length;

export const stationUniquePayers = (
	payerExposure: StationFleetState["payerExposure"],
): boolean =>
	new Set(payerExposure.map((entry) => entry.payer)).size ===
	payerExposure.length;

export const stationFundedReservations = (
	payerExposure: StationFleetState["payerExposure"],
	reservations: StationFleetState["reservations"],
): boolean => {
	const available = new Map<PayerId, number>();
	for (const entry of payerExposure)
		available.set(entry.payer, entry.exposureMicros);
	for (const item of reservations) {
		const balance = available.get(item.payer);
		if (balance === undefined || balance < item.reservedMicros) return false;
		available.set(item.payer, balance - item.reservedMicros);
	}
	return true;
};

export const stationUniqueJobs = (
	reservations: StationFleetState["reservations"],
): boolean =>
	new Set(reservations.map((item) => item.jobId)).size === reservations.length;

export const stationPayerBalance = (
	exposureMicros: StationFleetState["exposureMicros"],
	payerExposure: StationFleetState["payerExposure"],
): boolean =>
	exposureMicros ===
	payerExposure.reduce((sum, entry) => sum + entry.exposureMicros, 0);

export const stationPoolOccupancy = (
	reservations: StationFleetState["reservations"],
	pools: StationFleetState["pools"],
): boolean => {
	const active = new Map<RunnerPoolId, number>();
	for (const item of reservations)
		active.set(item.poolId, (active.get(item.poolId) ?? 0) + 1);
	return (
		pools.every((pool) => pool.activeJobs === (active.get(pool.poolId) ?? 0)) &&
		pools.reduce((sum, pool) => sum + pool.activeJobs, 0) ===
			reservations.length
	);
};

export class StationFleet extends Domain.Aggregate("StationFleet", {
	id: StationId,
	state: StationFleetState,
	initial: {
		ceilingMicros: null,
		exposureMicros: ZERO_MICROS,
		nextSlotSeq: ZERO_COUNT,
		pools: [],
		payerExposure: [],
		reservations: [],
	},
	keyOf: (command) => command.aggregateId,
	commands: [
		ConfigureStationBudget,
		RegisterRunnerPool,
		SetRunnerPoolHealth,
		ReserveBalancedSlot,
		ReleaseBalancedSlot,
	],

	invariants: {
		uniqueSlots: (state) => stationUniqueSlots(state.reservations),
		uniquePools: (state) => stationUniquePools(state.pools),
		uniquePayers: (state) => stationUniquePayers(state.payerExposure),
		fundedReservations: (state) =>
			stationFundedReservations(state.payerExposure, state.reservations),
		uniqueJobs: (state) => stationUniqueJobs(state.reservations),
		payerBalance: (state) =>
			stationPayerBalance(state.exposureMicros, state.payerExposure),
		poolOccupancy: (state) =>
			stationPoolOccupancy(state.reservations, state.pools),
	},
	transitions: {
		slotSequence: ({ before, command, after }) =>
			after.nextSlotSeq ===
			before.nextSlotSeq + (command._tag === "ReserveBalancedSlot" ? 1 : 0),
		reservationWithinBudget: ({ after, command }) =>
			command._tag !== "ReserveBalancedSlot" ||
			(after.reservations.some((item) => item.jobId === command.jobId) &&
				(after.ceilingMicros === null ||
					after.exposureMicros <= after.ceilingMicros)),
	},
	decide: {
		ConfigureStationBudget: (state, cmd) => {
			if (
				cmd.ceilingMicros !== null &&
				cmd.ceilingMicros < state.exposureMicros
			) {
				return new BudgetCeilingBelowExposure({
					exposureMicros: state.exposureMicros,
					ceilingMicros: cmd.ceilingMicros,
				});
			}
			return [
				new StationBudgetConfigured({ ceilingMicros: cmd.ceilingMicros }),
			];
		},
		RegisterRunnerPool: (_state, cmd) => [
			new RunnerPoolRegistered({ spec: cmd.spec }),
		],
		SetRunnerPoolHealth: (state, cmd) => {
			const exists = state.pools.some((pool) => pool.poolId === cmd.poolId);
			if (!exists) return new UnknownRunnerPool({ poolId: cmd.poolId });
			return [
				new RunnerPoolHealthChanged({
					poolId: cmd.poolId,
					health: cmd.health,
					enabled: cmd.enabled,
				}),
			];
		},
		ReserveBalancedSlot: (state, cmd) => {
			const duplicate = state.reservations.find(
				(item) => item.jobId === cmd.jobId,
			);
			if (duplicate) {
				return new DuplicateJobReservation({
					jobId: cmd.jobId,
					existingSlotId: duplicate.slotId,
				});
			}

			const excluded =
				cmd.excludedPoolIds.length === 0
					? undefined
					: new Set(cmd.excludedPoolIds);
			const reasons: NonEmptyReason[] = [];
			let chosen: PoolCandidate | undefined;
			let budgetBlocked:
				| {
						readonly requestedMicros: NonNegativeMicros;
						readonly ceilingMicros: NonNegativeMicros;
						readonly exposureMicros: NonNegativeMicros;
				  }
				| undefined;

			let payers: Map<PayerId, NonNegativeMicros> | undefined;
			for (const pool of state.pools) {
				if (excluded?.has(pool.poolId)) {
					reasons.push(NonEmptyReason.make(`${pool.poolId}:excluded`));
					continue;
				}
				if (!pool.enabled) {
					reasons.push(NonEmptyReason.make(`${pool.poolId}:disabled`));
					continue;
				}
				if (pool.health !== "healthy") {
					reasons.push(NonEmptyReason.make(`${pool.poolId}:${pool.health}`));
					continue;
				}
				if (pool.activeJobs >= pool.concurrency) {
					reasons.push(NonEmptyReason.make(`${pool.poolId}:saturated`));
					continue;
				}
				if (cmd.requirements.needsDocker && !pool.docker) {
					reasons.push(NonEmptyReason.make(`${pool.poolId}:no-docker`));
					continue;
				}
				if (cmd.requirements.isolationRequired && !pool.isolated) {
					reasons.push(NonEmptyReason.make(`${pool.poolId}:not-isolated`));
					continue;
				}
				if (cmd.requirements.publicRepository && !pool.publicRepositories) {
					reasons.push(NonEmptyReason.make(`${pool.poolId}:private-only`));
					continue;
				}

				const costMicros = cmd.requirements.minutes * pool.costPerMinuteMicros;
				if (!isNonNegativeMicros(costMicros)) {
					return new NoEligibleRunnerPool({
						reasons: [NonEmptyReason.make(`${pool.poolId}:cost-overflow`)],
					});
				}
				if (
					state.ceilingMicros !== null &&
					state.exposureMicros + costMicros > state.ceilingMicros
				) {
					budgetBlocked = {
						exposureMicros: state.exposureMicros,
						requestedMicros: costMicros,
						ceilingMicros: state.ceilingMicros,
					};
					reasons.push(NonEmptyReason.make(`${pool.poolId}:station-budget`));
					continue;
				}
				if (pool.payerBudgetMicros !== null) {
					if (
						payers === undefined &&
						state.pools.length >= 32 &&
						state.payerExposure.length >= 32
					)
						payers = indexPayers(state.payerExposure);
					const currentPayerExposure =
						payers === undefined
							? payerExposureFor(state, pool.payer)
							: (payers.get(pool.payer) ?? ZERO_MICROS);
					if (currentPayerExposure + costMicros > pool.payerBudgetMicros) {
						budgetBlocked = {
							exposureMicros: currentPayerExposure,
							requestedMicros: costMicros,
							ceilingMicros: pool.payerBudgetMicros,
						};
						reasons.push(NonEmptyReason.make(`${pool.poolId}:payer-budget`));
						continue;
					}
				}
				const candidate = { pool, costMicros };
				if (
					chosen === undefined ||
					compareCandidates(candidate, chosen) === -1
				) {
					chosen = candidate;
				}
			}

			if (!chosen) {
				if (
					budgetBlocked !== undefined &&
					reasons.every((r) => r.endsWith("-budget") || r.endsWith(":excluded"))
				) {
					return new BudgetCeilingExceeded(budgetBlocked);
				}
				return new NoEligibleRunnerPool({ reasons });
			}

			if (!isNonNegativeMicros(state.exposureMicros + chosen.costMicros)) {
				return new NoEligibleRunnerPool({
					reasons: [
						NonEmptyReason.make(`${chosen.pool.poolId}:exposure-overflow`),
					],
				});
			}
			const slotId = SlotId.make(
				`slot-${state.nextSlotSeq + 1}-${chosen.pool.poolId}`,
			);
			return [
				new BalancedSlotReserved({
					slotId,
					jobId: cmd.jobId,
					poolId: chosen.pool.poolId,
					tier: chosen.pool.tier,
					runnerLabel: chosen.pool.runnerLabel,
					payer: chosen.pool.payer,
					reservedMicros: chosen.costMicros,
				}),
			];
		},
		ReleaseBalancedSlot: (state, cmd) => {
			const reservation = state.reservations.find(
				(item) => item.slotId === cmd.slotId,
			);
			if (!reservation) {
				return [
					new BalancedSlotReleaseSkipped({
						slotId: cmd.slotId,
						reason: NonEmptyReason.make("slot-not-active"),
					}),
				];
			}
			return [
				new BalancedSlotReleased({
					slotId: reservation.slotId,
					jobId: reservation.jobId,
					poolId: reservation.poolId,
					payer: reservation.payer,
					reservedMicros: reservation.reservedMicros,
					settledMicros: cmd.settledMicros,
				}),
			];
		},
	},
	evolve: {
		StationBudgetConfigured: (state, event) => ({
			...state,
			ceilingMicros: event.ceilingMicros,
		}),
		RunnerPoolRegistered: (state, event) => {
			const existing = state.pools.find(
				(pool) => pool.poolId === event.spec.poolId,
			);
			const nextEntry: PoolEntry = {
				...event.spec,
				activeJobs: existing?.activeJobs ?? ZERO_COUNT,
				health: existing?.health ?? "healthy",
				enabled: existing?.enabled ?? true,
			};
			const pools = existing
				? state.pools.map((pool) =>
						pool.poolId === event.spec.poolId ? nextEntry : pool,
					)
				: [...state.pools, nextEntry];
			return { ...state, pools };
		},
		RunnerPoolHealthChanged: (state, event) => ({
			...state,
			pools: state.pools.map((pool) =>
				pool.poolId === event.poolId
					? { ...pool, health: event.health, enabled: event.enabled }
					: pool,
			),
		}),
		BalancedSlotReserved: (state, event) => ({
			...state,
			nextSlotSeq: NonNegativeCount.make(state.nextSlotSeq + 1),
			exposureMicros: NonNegativeMicros.make(
				state.exposureMicros + event.reservedMicros,
			),
			payerExposure: updatePayerExposure(
				state.payerExposure,
				event.payer,
				event.reservedMicros,
			),
			pools: state.pools.map((pool) =>
				pool.poolId === event.poolId
					? {
							...pool,
							activeJobs: NonNegativeCount.make(pool.activeJobs + 1),
						}
					: pool,
			),
			reservations: [
				...state.reservations,
				{
					slotId: event.slotId,
					jobId: event.jobId,
					poolId: event.poolId,
					tier: event.tier,
					runnerLabel: event.runnerLabel,
					payer: event.payer,
					reservedMicros: event.reservedMicros,
				},
			],
		}),
		BalancedSlotReleased: (state, event) => {
			const delta = event.settledMicros - event.reservedMicros;
			return {
				...state,
				exposureMicros: toNonNegativeMicros(state.exposureMicros + delta),
				payerExposure: updatePayerExposure(
					state.payerExposure,
					event.payer,
					delta,
				),
				pools: state.pools.map((pool) =>
					pool.poolId === event.poolId
						? { ...pool, activeJobs: toNonNegativeCount(pool.activeJobs - 1) }
						: pool,
				),
				reservations: state.reservations.filter(
					(item) => item.slotId !== event.slotId,
				),
			};
		},
		BalancedSlotReleaseSkipped: (state) => state,
	},
	reply: {
		ReserveBalancedSlot: (_state, events) => {
			const reserved = events.find(
				(event): event is BalancedSlotReserved =>
					event._tag === "BalancedSlotReserved",
			);
			return {
				slotId: reserved?.slotId ?? SlotId.make("slot-unassigned"),
				poolId: reserved?.poolId ?? RunnerPoolId.make("pool-unassigned"),
				tier: reserved?.tier ?? "hosted",
				runnerLabel: reserved?.runnerLabel ?? RunnerLabel.make("hosted-linux"),
				reservedMicros: reserved?.reservedMicros ?? ZERO_MICROS,
			};
		},
	},
}) {}
