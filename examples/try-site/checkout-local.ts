import type { CheckoutDeployment } from "./budget-route.js";
import { checkoutApplication } from "./checkout/application.js";
import station from "./checkout.station.js";

export function localCheckout(): readonly CheckoutDeployment[] {
	const checkout = checkoutApplication.entrypoint("web")?.();
	if (!checkout) throw new Error("Checkout requires a web entrypoint");
	return station.yards.map((yard, index) => ({
		yard,
		resourceType: "local-handler",
		endpoint: new URL(`http://host-${index + 1}.test/checkout`),
		request: async (url, method) =>
			checkout(new Request(url, { method }), yard.name),
	}));
}
