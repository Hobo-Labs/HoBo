import type { Offer } from "./catalog.js";
import { tokenPrice } from "./pricing.js";
import type { Task } from "./task.js";
import { benchmark } from "./task-evidence.js";

export type Trial = Pick<Task, "category" | "tier"> & {
	model: string;
	attempts: number;
	passed: number;
	outputTokens: number;
};
export function taskCost(
	offer: Offer,
	task: Task,
	estimatedInput: number,
	limit: number,
	trials: readonly Trial[],
) {
	const local = trials.find(
		(row) =>
			row.category === task.category &&
			row.tier === task.tier &&
			row.model === offer.tag + "/" + offer.id,
	);
	const evidence = local
		? {
				name: "Workload evaluation",
				percent: (100 * local.passed) / local.attempts,
				floor: { light: 70, standard: 75, advanced: 80, frontier: 90 }[
					task.tier
				],
				url: "",
				attempts: local.attempts,
			}
		: benchmark(offer, task);
	if (
		(!local &&
			trials.some(
				(row) => row.category === task.category && row.tier === task.tier,
			)) ||
		!evidence ||
		!evidence.percent
	)
		return;
	const expectedOutput = local
		? local.outputTokens / local.attempts
		: task.expectedOutput;
	const lower = Math.floor(expectedOutput);
	const price = tokenPrice(offer, { input: estimatedInput, output: lower });
	if (!price) return;
	let attemptCents = price.cents;
	if (expectedOutput !== lower) {
		const upper = tokenPrice(offer, {
			input: estimatedInput,
			output: lower + 1,
		});
		if (!upper) return;
		attemptCents += (upper.cents - price.cents) * (expectedOutput - lower);
	}
	return {
		evidence,
		estimatedInput,
		expectedOutput,
		attemptCents,
		perSuccessCents: (attemptCents * 100) / evidence.percent,
		qualified: evidence.percent >= evidence.floor && expectedOutput <= limit,
	};
}
