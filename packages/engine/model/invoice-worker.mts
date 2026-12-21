import { strictEqual } from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";
import { solveSmt } from "@hobo/model-check/smt";

export type PrecisionBatch = {
	input: string;
	expected: string;
	label: string;
};

const batches: PrecisionBatch[] = workerData;
for (const { input, expected, label } of batches) {
	const output = solveSmt(30, { input, encoding: "utf8" });
	strictEqual(output.trim(), expected, label);
}
parentPort?.postMessage(batches.length);
