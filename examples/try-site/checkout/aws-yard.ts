import { Yard } from "@hobo/yard-aws";
import { awsWebFunctionSource } from "@hobo/iac-alchemy/aws/http-mapper";
import { checkoutSource } from "./aws-source.js";
import { checkoutFile, sourceFence } from "./source.js";

const main = checkoutFile("aws-main.ts");
const settings = {
	authType: "ApplicationManaged",
	maxEnvironments: 2,
	rateLimit: 100,
} as const;
export const awsCheckout = Yard({
	name: "AWS",
	properties: { monthlyEstimate: 8, initialCredit: 8 },
	http: {
		...settings,
		source: checkoutSource,
		main,
		sourceFence: sourceFence(
			awsWebFunctionSource("checkout", "web", main),
			[main, checkoutFile("aws-source.ts"), checkoutFile("application.ts")],
			JSON.stringify(settings),
		),
		verifySource: (claim) =>
			claim.main === main &&
			claim.source === checkoutSource &&
			claim.authType === settings.authType &&
			claim.maxEnvironments === settings.maxEnvironments &&
			claim.rateLimit === settings.rateLimit,
	},
});
