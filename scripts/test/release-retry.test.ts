import { describe, expect, it } from "vitest";
import {
	isRetryableReleaseBlock,
	RELEASE_RETRYABLE_BLOCK_PASSES,
	type ReleaseDriveState,
	type ReleaseObservation,
	releaseRetryBudget,
	runReleasePass,
} from "../lib/release-retry.mts";

const converged: ReleaseObservation = {
	observed: "RECONCILE_STATUS_CONVERGED",
	observedReasons: [],
};
const rejected = (code: string): ReleaseObservation => ({
	observed: "RECONCILE_STATUS_BLOCKED",
	observedReasons: [{ code }],
});
const blocked = (code: string): ReleaseDriveState => ({
	state: "PROMOTION_STATE_ROLLING_OUT",
	reasons: [],
	...rejected(code),
});

async function release(
	observations: readonly ReleaseObservation[],
	passes = 20,
) {
	let state = "PROMOTION_STATE_ROLLING_OUT";
	let observation: ReleaseObservation = {};
	let reconciles = 0;
	const budget = releaseRetryBudget();
	for (let pass = 0; pass < passes; pass++) {
		const at = await runReleasePass(
			{
				advance: async () => {},
				reconcile: async () => {
					observation =
						observations[Math.min(reconciles, observations.length - 1)] ?? {};
					reconciles += 1;
					return observation;
				},
				settle: async () => {
					if (state !== "PROMOTION_STATE_ROLLING_OUT") return;
					state =
						observation.observed === "RECONCILE_STATUS_BLOCKED"
							? "PROMOTION_STATE_FAILED"
							: "PROMOTION_STATE_PROMOTED";
				},
				promotion: async () => ({ state, reasons: [] }),
			},
			(at) => budget.retry(at, passes - pass - 1),
		);
		if (!at.retrying) break;
	}
	return { state, reconciles };
}

describe("release reconcile retry", () => {
	it("counts only a non-terminal provider rejection as retryable", () => {
		expect(isRetryableReleaseBlock(blocked("RESOLVER_PROVIDER_REJECTED"))).toBe(
			true,
		);
		expect(isRetryableReleaseBlock(blocked("reconcile-cancelled"))).toBe(true);
		expect(
			isRetryableReleaseBlock(blocked("RESOLVER_CREDENTIAL_MISSING")),
		).toBe(false);
		expect(
			isRetryableReleaseBlock({
				...blocked("RESOLVER_PROVIDER_REJECTED"),
				state: "PROMOTION_STATE_FAILED",
			}),
		).toBe(false);
		expect(
			isRetryableReleaseBlock({
				...blocked("RESOLVER_PROVIDER_REJECTED"),
				observedReasons: [],
			}),
		).toBe(false);
	});

	it.each(Array.from({ length: RELEASE_RETRYABLE_BLOCK_PASSES }, (_, n) => n))(
		"promotes when the provider accepts after %i rejections",
		async (n) => {
			expect(
				await release([
					...Array.from({ length: n }, () =>
						rejected("RESOLVER_PROVIDER_REJECTED"),
					),
					converged,
				]),
			).toEqual({ state: "PROMOTION_STATE_PROMOTED", reconciles: n + 1 });
		},
	);

	it("fails once the attempts are spent", async () => {
		expect(await release([rejected("RESOLVER_PROVIDER_REJECTED")])).toEqual({
			state: "PROMOTION_STATE_FAILED",
			reconciles: RELEASE_RETRYABLE_BLOCK_PASSES,
		});
	});

	it("fails on the last drive pass even with attempts left", async () => {
		expect(await release([rejected("RESOLVER_PROVIDER_REJECTED")], 2)).toEqual({
			state: "PROMOTION_STATE_FAILED",
			reconciles: 2,
		});
	});

	it("fails at once on a refusal another reconcile cannot fix", async () => {
		expect(await release([rejected("RESOLVER_CREDENTIAL_MISSING")])).toEqual({
			state: "PROMOTION_STATE_FAILED",
			reconciles: 1,
		});
	});
});
