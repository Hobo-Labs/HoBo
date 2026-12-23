import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import "@hobo/data-node-sqlite/install";
import {
	createVirtualClock,
	createWallClock,
} from "../../../../../../test/setup/load/clock.js";
import { loadStages } from "../../../../../../test/setup/load/stages.js";
import { simulateWebhookLoad } from "./webhook-load/simulation.js";
import type { WebhookPlan } from "./webhook-load/workload.js";

const { values } = parseArgs({
	options: {
		clock: { type: "string", default: "virtual" },
		seed: { type: "string", default: "1162" },
		peak: { type: "string", default: "1" },
		matrix: { type: "string", default: "15" },
		"tick-ms": { type: "string", default: "5000" },
		batch: { type: "string", default: "10" },
		"peak-seconds": { type: "string", default: "60" },
		"burst-seconds": { type: "string", default: "60" },
		"soak-seconds": { type: "string", default: "1800" },
		"recovery-seconds": { type: "string", default: "60" },
		saturation: { type: "boolean", default: false },
		"step-seconds": { type: "string", default: "300" },
		"max-rate": { type: "string", default: "64" },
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
const batch = positive("batch");
if (!Number.isSafeInteger(batch))
	throw new Error("--batch must be a whole number");
const shared = {
	seed: positive("seed"),
	tickMs: positive("tick-ms"),
	batch,
};

async function run(plan: WebhookPlan) {
	const directory = mkdtempSync(join(tmpdir(), "hobo-webhook-load-"));
	try {
		return await simulateWebhookLoad(
			plan,
			makeClock(),
			join(directory, "relay.sqlite"),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (values.saturation) {
	const seconds = positive("step-seconds");
	const maxRate = positive("max-rate");
	if (seconds * 1000 < 10 * shared.tickMs)
		throw new Error("--step-seconds must cover at least ten ticks");
	const steps = [];
	let sustained: number | null = null;
	let saturatedAt: number | null = null;
	for (
		let rate = positive("peak");
		rate <= maxRate && saturatedAt === null;
		rate *= 2
	) {
		const { outcome, host } = await run({
			...shared,
			peakPerSecond: rate,
			matrixPerSecond: 0,
			faults: false,
			stages: [{ name: "peak", seconds, factor: 1 }],
		});
		const [stage] = outcome.stages;
		if (!stage) throw new Error("the saturation step reported no stage");
		const saturated =
			stage.limited > 0 ||
			(stage.endBacklog ?? 0) > 2 * rate * (shared.tickMs / 1000);
		if (saturated) saturatedAt = rate;
		else sustained = rate;
		steps.push({ rate, saturated, stage, host });
	}
	console.log(
		JSON.stringify(
			{ clock: values.clock, ...shared, sustained, saturatedAt, steps },
			null,
			"\t",
		),
	);
} else {
	const report = await run({
		...shared,
		peakPerSecond: positive("peak"),
		matrixPerSecond: positive("matrix"),
		faults: true,
		stages: loadStages({
			peak: positive("peak-seconds"),
			burst: positive("burst-seconds"),
			soak: positive("soak-seconds"),
			recovery: positive("recovery-seconds"),
		}),
	});
	console.log(JSON.stringify({ clock: values.clock, ...report }, null, "\t"));
}
