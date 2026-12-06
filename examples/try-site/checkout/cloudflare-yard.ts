import { Yard } from "@hobo/yard-cloudflare";
import { checkoutFile, sourceFence } from "./source.js";

const main = checkoutFile("cloudflare-worker.ts");
export const cloudflareCheckout = Yard({
	name: "Cloudflare",
	properties: { monthlyEstimate: 3 },
	primitives: {
		workerModules: { web: main },
		sourceFence: sourceFence(
			{
				resourceType: "Cloudflare.Worker",
				resourceId: "web",
				bindleName: "checkout",
				applicationName: "web",
				sourcePath: main,
				sourceKind: "worker",
			},
			[main, checkoutFile("application.ts")],
		),
	},
});
