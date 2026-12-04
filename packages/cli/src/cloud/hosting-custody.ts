import type { EventEnvelope } from "@hobo/core";
import { isJsonObject } from "../json.js";
import { CliError } from "../shell/errors.js";

/** A budgeted request can already own a financial hold before the gateway
 * appends its reservation and plan. Both journal phases require supervision. */
export function hasHostingCustody(history: readonly EventEnvelope[]): boolean {
	return history.some(({ type, data }) => {
		if (type !== "deployment.Requested")
			return type === "hosting.BudgetReserved";
		if (!isJsonObject(data) || !isJsonObject(data.config))
			throw new CliError(
				"The deployment journal is missing its original hosting configuration.",
				1,
				"HOBO_HOSTING_EVIDENCE_INVALID",
				[
					"Verify the original deployment request and its budget reservation in the owning Yard before retrying.",
				],
			);
		return Object.hasOwn(data.config, "budgetId");
	});
}
