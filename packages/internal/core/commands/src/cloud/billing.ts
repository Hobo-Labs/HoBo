import {
	type BillingStatement,
	billingSections,
	billingStatement,
	parseBillingRecord,
} from "@hobo/economics-pricing/billing-statement";
import { readProjectFile, sectionLines } from "./costs.js";

export const BILLING_FILE = "hobo.billing.json";

export async function projectBilling(
	projectDir: string,
	now: number,
): Promise<BillingStatement | undefined> {
	const text = await readProjectFile(projectDir, BILLING_FILE);
	return text === undefined
		? undefined
		: billingStatement(parseBillingRecord(JSON.parse(text)), {
				asOf: new Date(now).toISOString(),
			});
}

export function billingLines(statement: BillingStatement): string {
	return [
		sectionLines(billingSections(statement)),
		"",
		"How to act",
		"  Stop and keep storage: pause the app in your host's console. The stopped cost above is for this.",
		"  Remove everything: hobo down removes every resource HoBo created, stored data included. Run hobo down --what-if first.",
		"  After that: charges up to the removal still appear on the final bill. Resources that HoBo did not create, and accounts you connected yourself, keep billing until you close them there.",
		"  Change hosting: compare hosts in hobo.costs.json with hobo plan, then approve a new quote.",
	].join("\n");
}
