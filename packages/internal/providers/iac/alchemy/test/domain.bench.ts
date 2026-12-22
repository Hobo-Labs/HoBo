import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { test } from "vitest";
import {
	BudgetAccount,
	ExpireBudgetHolds,
} from "../src/domain/broker/BudgetAccount.aggregate.js";
import {
	CdStage,
	type CdStageState,
} from "../src/domain/cd/CdStage.aggregate.js";
import {
	ReleaseBalancedSlot,
	ReserveBalancedSlot,
	StationFleet,
	StationFleetState,
} from "../src/domain/ci/StationFleet.aggregate.js";
import {
	ConfigureDispatchAccount,
	DispatchAccount,
	ReserveDispatch,
} from "../src/domain/dispatcher/DispatchAccount.aggregate.js";
import { stagePromotion } from "./stage-promotion.js";

const now = DateTime.makeUnsafe(1000);
const reserve = Schema.decodeSync(ReserveBalancedSlot)({
	_tag: "ReserveBalancedSlot",
	aggregateId: "bench",
	jobId: "pending",
	excludedPoolIds: [],
	requirements: {
		minutes: 5,
		needsDocker: true,
		isolationRequired: false,
		publicRepository: false,
	},
});
for (const size of [8, 128]) {
	const fleet = Schema.decodeSync(StationFleetState)({
		...StationFleet.definition.initial,
		pools: Array.from({ length: size }, (_, i) => ({
			poolId: `pool-${i}`,
			tier: "local",
			role: "primary",
			runnerLabel: "linux",
			concurrency: 10,
			activeJobs: 0,
			costPerMinuteMicros: (i * 37 + 3) % size,
			payer: "local",
			payerBudgetMicros: null,
			isolated: false,
			docker: true,
			publicRepositories: false,
			health: "healthy",
			enabled: true,
		})),
	});
	const run = () => StationFleet.predict(fleet, reserve, { now });
	const result = run();
	if (result._tag !== "Accepted" || result.events[0]?.reservedMicros !== 0)
		throw new Error("Wrong pool");
	test(`reserve from ${size} pools`, async ({ bench }) => {
		const measurement = await bench(`reserve from ${size} pools`, () => {
			run();
		}).run();
		console.log(measurement.name, measurement.latency.p50 * 1000, "µs median");
	});
	if (size === 128) {
		for (const budget of [null, 1000]) {
			const priced = Schema.decodeSync(StationFleetState)({
				...fleet,
				exposureMicros: size,
				payerExposure: fleet.pools.map(({ poolId }) => ({
					payer: poolId,
					exposureMicros: 1,
				})),
				pools: fleet.pools.map((pool) => ({
					...pool,
					payer: pool.poolId,
					payerBudgetMicros: budget,
				})),
			});
			const select = () => StationFleet.predict(priced, reserve, { now });
			const selected = select();
			if (
				selected._tag !== "Accepted" ||
				selected.events[0]?.reservedMicros !== 0 ||
				selected.events[0]?.payer !==
					priced.pools.find((pool) => pool.costPerMinuteMicros === 0)?.payer
			)
				throw new Error("Wrong priced pool");
			const name =
				budget === null
					? "reserve with 128 payers"
					: "reserve with 128 budgeted payers";
			test(name, async ({ bench }) => {
				const measurement = await bench(name, () => {
					select();
				}).run();
				console.log(
					measurement.name,
					measurement.latency.p50 * 1000,
					"µs median",
				);
			});
		}
	}
	let busy = fleet;
	for (let i = 0; i < size; i++) {
		const job = Schema.decodeSync(ReserveBalancedSlot)({
			...reserve,
			jobId: `job-${i}`,
		});
		const next = StationFleet.predict(busy, job, { now });
		if (next._tag !== "Accepted")
			throw new Error("Reservation fixture rejected");
		busy = next.state;
	}
	const last = busy.reservations.at(-1);
	if (!last || busy.reservations.length !== size)
		throw new Error("Wrong reservation count");
	const release = Schema.decodeSync(ReleaseBalancedSlot)({
		_tag: "ReleaseBalancedSlot",
		aggregateId: reserve.aggregateId,
		slotId: last.slotId,
		settledMicros: last.reservedMicros + 1,
	});
	const settle = () => StationFleet.predict(busy, release, { now });
	const settled = settle();
	if (
		settled._tag !== "Accepted" ||
		settled.events[0]?._tag !== "BalancedSlotReleased" ||
		settled.state.reservations.length !== size - 1 ||
		settled.state.exposureMicros !== busy.exposureMicros + 1 ||
		settled.state.payerExposure[0]?.exposureMicros !==
			settled.state.exposureMicros
	)
		throw new Error("Incorrect settlement");
	const label = `release last of ${size} reservations`;
	test(label, async ({ bench }) => {
		const measurement = await bench(label, () => {
			settle();
		}).run();
		console.log(measurement.name, measurement.latency.p50 * 1000, "µs median");
	});
}

const account = Schema.decodeSync(BudgetAccount.definition.state)({
	...BudgetAccount.definition.initial,
	ceilingMicros: 1000,
	heldMicros: 256,
	holds: Array.from({ length: 256 }, (_, i) => ({
		holdId: String(i),
		providerId: "p",
		amountMicros: 1,
		uncertain: false,
		expiresAtMs: i,
	})),
});
const expire = Schema.decodeSync(ExpireBudgetHolds)({
	_tag: "ExpireBudgetHolds",
	aggregateId: "bench",
	nowMs: 127,
});
const expireBatch = () => BudgetAccount.predict(account, expire, { now });
const expired = expireBatch();
if (expired._tag !== "Accepted" || expired.state.heldMicros !== 128)
	throw new Error("Wrong hold exposure");
test("expire 128 of 256 holds", async ({ bench }) => {
	const measurement = await bench("expire 128 of 256 holds", () => {
		expireBatch();
	}).run();
	console.log(measurement.name, measurement.latency.p50 * 1000, "µs median");
});

const dispatch = DispatchAccount.predict(
	DispatchAccount.definition.initial,
	Schema.decodeSync(ConfigureDispatchAccount)({
		_tag: "ConfigureDispatchAccount",
		aggregateId: "runner:local",
		listUnitMicros: 10,
		freeHeadroom: 1,
		rateHeadroom: 100,
		concurrencyHeadroom: 4,
		budgetCapMicros: 1000,
	}),
	{ now },
);
if (dispatch._tag !== "Accepted") throw new Error("Dispatch setup failed");
const dispatchCommand = Schema.decodeSync(ReserveDispatch)({
	_tag: "ReserveDispatch",
	aggregateId: "runner:local",
	units: 3,
	estimatedMicros: 20,
	expiresAtMs: 50,
	reservationId: "job",
});
const reserveDispatch = () =>
	DispatchAccount.predict(dispatch.state, dispatchCommand, { now });
const reserved = reserveDispatch();
if (
	reserved._tag !== "Accepted" ||
	reserved.state._tag !== "Configured" ||
	reserved.state.heldMicros !== 20
)
	throw new Error("Wrong dispatch exposure");
test("reserve dispatch", async ({ bench }) => {
	const measurement = await bench("reserve dispatch", () => {
		reserveDispatch();
	}).run();
	console.log(measurement.name, measurement.latency.p50 * 1000, "µs median");
});

const decodeStageCommand = Schema.decodeSync(
	Schema.Union(CdStage.definition.commands),
);
let stage: CdStageState = CdStage.definition.initial;
for (const input of stagePromotion(
	"prod",
	"delivery",
	"sha256:release",
	"commit-1",
)) {
	const command = decodeStageCommand(input);
	const before: CdStageState = stage;
	const runStage = () => CdStage.predict(before, command, { now });
	const result = runStage();
	if (result._tag !== "Accepted") throw new Error(command._tag);
	stage = result.state;
	test(command._tag, async ({ bench }) => {
		const measurement = await bench(command._tag, () => {
			runStage();
		}).run();
		console.log(measurement.name, measurement.latency.p50 * 1000, "µs median");
	});
}
if (
	stage._tag !== "Idle" ||
	!stage.currentVerified ||
	stage.currentRevision !== "commit-1"
)
	throw new Error("Wrong stage verification");
