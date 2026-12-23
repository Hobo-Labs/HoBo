import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import "@hobo/data-node-sqlite/install";
import { createVirtualClock, createWallClock } from "./agent-load/clock.js";
import { simulateAgentLoad } from "./agent-load/simulation.js";
import type { LoadPlan } from "./agent-load/workload.js";

const { values } = parseArgs({
	options: {
		clock: { type: "string", default: "virtual" },
		seed: { type: "string", default: "1162" },
		peak: { type: "string", default: "8" },
		slots: { type: "string", default: "8" },
		"latency-scale": { type: "string", default: "1" },
		"peak-seconds": { type: "string", default: "60" },
		"burst-seconds": { type: "string", default: "30" },
		"soak-seconds": { type: "string", default: "600" },
		"recovery-seconds": { type: "string", default: "60" },
		saturation: { type: "boolean", default: false },
		"step-seconds": { type: "string", default: "8" },
		"max-rate": { type: "string", default: "1024" },
		"max-wait-ms": { type: "string", default: "2000" },
	},
});

function positive(name: Exclude<keyof typeof values, "saturation" | "clock">) {
	const value = Number(values[name]);
	if (!Number.isFinite(value) || value <= 0)
		throw new Error(`--${name} must be a positive number`);
	return value;
}
if (values.clock !== "virtual" && values.clock !== "wall")
	throw new Error("--clock must be virtual or wall");
const makeClock =
	values.clock === "virtual" ? createVirtualClock : createWallClock;

async function run(plan: LoadPlan) {
	const directory = mkdtempSync(join(tmpdir(), "hobo-agent-load-"));
	try {
		return await simulateAgentLoad(
			plan,
			makeClock(),
			join(directory, "journal.sqlite"),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const slots = positive("slots");
if (!Number.isSafeInteger(slots))
	throw new Error("--slots must be a whole number");
const shared = {
	seed: positive("seed"),
	slots,
	latencyScale: positive("latency-scale"),
};

if (values.saturation) {
	const maxWaitMs = positive("max-wait-ms");
	const maxRate = positive("max-rate");
	const steps = [];
	let saturatedAt: number | null = null;
	let sustained: number | null = null;
	for (
		let rate = positive("peak");
		rate <= maxRate && saturatedAt === null;
		rate *= 2
	) {
		const { outcome, host } = await run({
			...shared,
			peakPerSecond: rate,
			faults: false,
			stages: [{ name: "peak", seconds: positive("step-seconds"), factor: 1 }],
		});
		const [stage] = outcome.stages;
		if (!stage) throw new Error("the saturation step reported no stage");
		const saturated =
			stage.offered - stage.completed > stage.offered / 100 ||
			(stage.queueAgeMs.p99 ?? 0) > maxWaitMs;
		if (saturated) saturatedAt = rate;
		else sustained = rate;
		steps.push({ rate, saturated, ...stage, host });
	}
	console.log(
		JSON.stringify(
			{
				clock: values.clock,
				...shared,
				maxWaitMs,
				sustained,
				saturatedAt,
				steps,
			},
			null,
			"\t",
		),
	);
} else {
	const report = await run({
		...shared,
		peakPerSecond: positive("peak"),
		faults: true,
		stages: [
			{ name: "peak", seconds: positive("peak-seconds"), factor: 1 },
			{ name: "burst", seconds: positive("burst-seconds"), factor: 2 },
			{ name: "soak", seconds: positive("soak-seconds"), factor: 1 },
			{ name: "recovery", seconds: positive("recovery-seconds"), factor: 0.5 },
		],
	});
	console.log(JSON.stringify({ clock: values.clock, ...report }, null, "\t"));
}
