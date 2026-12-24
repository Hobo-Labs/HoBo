import { inspect } from "node:util";
import {
	type AnonymousPolicy,
	type AnonymousUsage,
	DEFAULT_ANONYMOUS_POLICY,
} from "@hobo/claims";
import { describe, expect, it } from "vitest";

import {
	createSponsoredDeployment,
	type SponsoredCreateInput,
	type SponsoredDeploymentPort,
	type SponsorLedger,
} from "../src/index.js";

const NOW = Date.UTC(2026, 7, 8, 12, 0, 0);
const COST = 500;

const POLICY: AnonymousPolicy = {
	...DEFAULT_ANONYMOUS_POLICY,
	allowedBootstrapClasses: ["sponsor"],
	sponsorBudgetMinorUnits: 1_000,
};

const IDLE: AnonymousUsage = {
	sessionDeployments: 0,
	riskBucketDeployments: 0,
	riskBucketWindowStartMs: NOW,
	concurrentProvisioning: 0,
	concurrentClaims: 0,
	sponsorResourceCount: 0,
	sponsorSpentMinorUnits: 0,
};

function memoryLedger(usage: AnonymousUsage = IDLE) {
	const holds = new Map<string, number>();
	const ledger: SponsorLedger = {
		reserve: async (hold, decide) => {
			await Promise.resolve();
			const others = [...holds]
				.filter(([key]) => key !== hold.idempotencyKey)
				.reduce((sum, [, cost]) => sum + cost, 0);
			const admission = decide({
				...usage,
				sponsorSpentMinorUnits: usage.sponsorSpentMinorUnits + others,
			});
			if (admission.ok) holds.set(hold.idempotencyKey, hold.costMinorUnits);
		},
	};
	return { holds, ledger };
}

function recordingPort() {
	const created: string[] = [];
	const port: SponsoredDeploymentPort = {
		createSponsoredDeployment: async ({ admission, idempotencyKey }) => {
			expect(admission.covers(idempotencyKey)).toBe(true);
			expect(admission.reservedMinorUnits).toBe(COST);
			created.push(idempotencyKey);
			return {
				projectId: `prj-${idempotencyKey}`,
				deploymentId: `dpl-${idempotencyKey}`,
				primaryUrl: "https://example.invalid",
			};
		},
	};
	return { created, port };
}

function input(
	ledger: SponsorLedger,
	overrides: Partial<SponsoredCreateInput> = {},
): SponsoredCreateInput {
	return {
		projectName: "trial",
		sponsorAccountId: "team_000000000000000000000000",
		sessionId: "session-1",
		riskBucketId: "bucket-1",
		idempotencyKey: "a",
		policy: POLICY,
		ledger,
		workload: {
			recipeId: "recipe.example/v1",
			requestedTtlMs: 60_000,
			estimatedSponsorCostMinorUnits: COST,
			sourceBytes: 1,
			fileCount: 1,
			largestFileBytes: 1,
		},
		nowMs: NOW,
		...overrides,
	};
}

describe("creating a sponsored deployment", () => {
	it("admits only what the budget still covers when requests race", async () => {
		const { created, port } = recordingPort();
		const { ledger } = memoryLedger();
		const results = await Promise.allSettled(
			["a", "b", "c"].map((idempotencyKey) =>
				createSponsoredDeployment(port, input(ledger, { idempotencyKey })),
			),
		);
		expect(created).toEqual(["a", "b"]);
		expect(results[2]).toMatchObject({
			status: "rejected",
			reason: { code: "SPONSOR_BUDGET_EXCEEDED" },
		});
	});

	it("keeps the hold after a failed create and does not count its retry twice", async () => {
		const { created, port } = recordingPort();
		const { holds, ledger } = memoryLedger({
			...IDLE,
			sponsorSpentMinorUnits: COST,
		});
		const failing: SponsoredDeploymentPort = {
			createSponsoredDeployment: async () => {
				throw new Error("timed out");
			},
		};
		await expect(
			createSponsoredDeployment(failing, input(ledger)),
		).rejects.toThrow("timed out");
		await expect(
			createSponsoredDeployment(port, input(ledger, { idempotencyKey: "b" })),
		).rejects.toMatchObject({ code: "SPONSOR_BUDGET_EXCEEDED" });
		await createSponsoredDeployment(port, input(ledger));
		expect(created).toEqual(["a"]);
		expect([...holds]).toEqual([["a", COST]]);
	});

	const refusals: readonly (readonly [
		string,
		string,
		Partial<SponsoredCreateInput>,
	])[] = [
		[
			"the ledger is unreachable",
			"SPONSOR_BUDGET_UNAVAILABLE",
			{
				ledger: {
					reserve: async () => {
						throw new Error("offline");
					},
				},
			},
		],
		[
			"the ledger never runs the check",
			"SPONSOR_BUDGET_UNAVAILABLE",
			{ ledger: { reserve: async () => undefined } },
		],
		[
			"the recorded spend is not a number",
			"SPONSOR_BUDGET_UNAVAILABLE",
			{
				ledger: memoryLedger({ ...IDLE, sponsorSpentMinorUnits: Number.NaN })
					.ledger,
			},
		],
		[
			"a retried ledger transaction can no longer read the spend",
			"SPONSOR_BUDGET_UNAVAILABLE",
			{
				ledger: {
					reserve: async (_hold, decide) => {
						decide(IDLE);
						try {
							decide({ ...IDLE, sponsorSpentMinorUnits: Number.NaN });
						} catch {
							return;
						}
					},
				},
			},
		],
		[
			"the idempotency key is blank",
			"SPONSOR_ADMISSION_REFUSED",
			{ idempotencyKey: " " },
		],
		[
			"the budget is not a number",
			"SPONSOR_ADMISSION_REFUSED",
			{ policy: { ...POLICY, sponsorBudgetMinorUnits: Number.NaN } },
		],
		[
			"the operator has not turned sponsoring on",
			"SPONSOR_ADMISSION_REFUSED",
			{ policy: DEFAULT_ANONYMOUS_POLICY },
		],
		[
			"the cost estimate is zero",
			"SPONSOR_ADMISSION_REFUSED",
			{
				workload: {
					...input(memoryLedger().ledger).workload,
					estimatedSponsorCostMinorUnits: 0,
				},
			},
		],
	];

	it("keeps the ledger's own error out of the refusal", async () => {
		const settled = await Promise.allSettled([
			createSponsoredDeployment(
				recordingPort().port,
				input({
					reserve: async () => {
						throw new Error("ledger-detail");
					},
				}),
			),
		]);
		const shown = inspect(settled, { depth: 9 });
		expect(shown).toContain("SPONSOR_BUDGET_UNAVAILABLE");
		expect(shown).not.toContain("ledger-detail");
	});

	it.each(refusals)("creates nothing when %s", async (_name, code, change) => {
		const { created, port } = recordingPort();
		await expect(
			createSponsoredDeployment(port, input(memoryLedger().ledger, change)),
		).rejects.toMatchObject({ code });
		expect(created).toEqual([]);
	});
});
