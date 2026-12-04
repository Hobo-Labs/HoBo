import { describe, expect, it } from "vitest";
import { authorizeBillingSpend } from "../src/pricing-authorization.js";

const billing = {
	quota: "default",
	quotaUsed: 0,
	quotaLimit: 1000,
	budgetUsd: 50,
	spendCapUsd: 40,
};
describe("authorizeBillingSpend", () => {
	it("authorizes the exact incremental USD quote", () => {
		const result = authorizeBillingSpend({
			quoteIncrementalDecimal: "5.25",
			billing,
		});
		expect(result).toEqual({ ok: true, authorizedUsd: "5.25", reasons: [] });
	});
	it("rejects negative quote incremental decimal", () => {
		expect(
			authorizeBillingSpend({ quoteIncrementalDecimal: "-0.01", billing })
				.reasons[0]?.code,
		).toBe("spend-estimate-invalid");
	});
	it("distinguishes a zero limit from explicit unlimited authority", () => {
		const zero = { ...billing, budgetUsd: 0, spendCapUsd: 0 };
		const quoteIncrementalDecimal = "0.000001";
		const refused = authorizeBillingSpend({
			quoteIncrementalDecimal,
			billing: zero,
		});
		expect(refused.reasons.map((reason) => reason.code)).toEqual([
			"spend-cap-exceeded",
			"budget-exceeded",
		]);
		expect(refused.authorizedUsd).toBe("0");
		expect(
			authorizeBillingSpend({ quoteIncrementalDecimal: "0", billing: zero }).ok,
		).toBe(true);
		expect(
			authorizeBillingSpend({
				quoteIncrementalDecimal,
				billing: { ...zero, budgetUnlimited: true, spendCapUnlimited: true },
			}).ok,
		).toBe(true);
	});
	it.each([
		[40, "40", "40.000000000000000001"],
		[1e-8, "0.00000001", "0.000000010000000000000001"],
		[1e21, "1000000000000000000000", "1000000000000000000001"],
	] as const)("enforces the exact budget boundary at %s", (budgetUsd, equal, excess) => {
		const policy = { ...billing, budgetUsd, spendCapUnlimited: true };
		expect(
			authorizeBillingSpend({ quoteIncrementalDecimal: equal, billing: policy })
				.ok,
		).toBe(true);
		expect(
			authorizeBillingSpend({
				quoteIncrementalDecimal: excess,
				billing: policy,
			}).ok,
		).toBe(false);
	});
});
