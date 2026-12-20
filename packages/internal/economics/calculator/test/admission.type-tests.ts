import type { AdmittedCommercialRequest } from "../src/commercial.js";
import type { CommercialRequest } from "../src/index.js";
import { parseCommercialRequest } from "../src/manifest.js";
import { assess } from "../src/risk.js";

export function admissionContracts(
	raw: CommercialRequest,
	admitted: AdmittedCommercialRequest,
) {
	// @ts-expect-error
	assess(raw, []);
	const parsed = parseCommercialRequest(raw);
	// @ts-expect-error
	const unchecked: AdmittedCommercialRequest = parsed;
	// @ts-expect-error
	const noBudget: AdmittedCommercialRequest = {
		...admitted,
		objective: "breach",
		budget: undefined,
	};
	// @ts-expect-error
	const noLimitBudget: AdmittedCommercialRequest = {
		...admitted,
		breachBps: 0,
		budget: undefined,
	};
	// @ts-expect-error
	const noOutcome: AdmittedCommercialRequest = {
		...admitted,
		objective: "unit",
		outcome: undefined,
	};
	if (admitted.objective === "unit") admitted.outcome.toUpperCase();
	if (admitted.objective === "breach") admitted.budget.toString();
	return [unchecked, noBudget, noLimitBudget, noOutcome];
}
