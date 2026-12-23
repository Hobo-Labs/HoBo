import { parseArgs } from "node:util";
import {
	createVirtualClock,
	createWallClock,
} from "../../../test/setup/load/clock.js";
import { loadStages } from "../../../test/setup/load/stages.js";
import { simulateGatewayLoad } from "./gateway-load/simulation.js";

const { values } = parseArgs({
	options: {
		clock: { type: "string", default: "virtual" },
		seed: { type: "string", default: "1162" },
		peak: { type: "string", default: "8" },
		"latency-scale": { type: "string", default: "1" },
		"peak-seconds": { type: "string", default: "60" },
		"burst-seconds": { type: "string", default: "30" },
		"soak-seconds": { type: "string", default: "600" },
		"recovery-seconds": { type: "string", default: "60" },
		saturation: { type: "boolean", default: false },
		"step-seconds": { type: "string", default: "6" },
		"max-rate": { type: "string", default: "65536" },
		"max-lag-ms": { type: "string", default: "100" },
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
if (values.saturation && values.clock !== "wall")
	throw new Error("--saturation needs --clock wall");
const shared = {
	seed: positive("seed"),
	latencyScale: positive("latency-scale"),
};

if (values.saturation) {
	const maxLagMs = positive("max-lag-ms");
	const maxRate = positive("max-rate");
	const steps = [];
	let sustained: number | null = null;
	let saturatedAt: number | null = null;
	for (
		let rate = positive("peak");
		rate <= maxRate && saturatedAt === null;
		rate *= 2
	) {
		const { outcome, host } = await simulateGatewayLoad(
			{
				...shared,
				peakPerSecond: rate,
				faults: false,
				evenPrincipals: Math.ceil(rate),
				stages: [
					{ name: "peak", seconds: positive("step-seconds"), factor: 1 },
				],
			},
			createWallClock(),
		);
		const saturated = (host.intakeLagMs.p99 ?? 0) > maxLagMs;
		if (saturated) saturatedAt = rate;
		else sustained = rate;
		steps.push({
			rate,
			saturated,
			stage: outcome.stages[0],
			peakInFlight: outcome.peakInFlight,
			host,
		});
	}
	console.log(
		JSON.stringify(
			{ clock: "wall", ...shared, maxLagMs, sustained, saturatedAt, steps },
			null,
			"\t",
		),
	);
} else {
	const report = await simulateGatewayLoad(
		{
			...shared,
			peakPerSecond: positive("peak"),
			faults: true,
			stages: loadStages({
				peak: positive("peak-seconds"),
				burst: positive("burst-seconds"),
				soak: positive("soak-seconds"),
				recovery: positive("recovery-seconds"),
			}),
		},
		values.clock === "virtual" ? createVirtualClock() : createWallClock(),
	);
	console.log(JSON.stringify({ clock: values.clock, ...report }, null, "\t"));
}
