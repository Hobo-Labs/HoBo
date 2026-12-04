import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
	BudgetRouterError,
	type BudgetServiceOffer,
	selectBudgetTarget,
} from "@hobo/economics-backend-routing";
import type { ProviderYard } from "@hobo/stations/yard";
import * as Schema from "effect/Schema";

type EndpointRequest = (
	endpoint: URL,
	method: "GET" | "HEAD",
) => Promise<Response>;

export interface CheckoutDeployment {
	readonly yard: ProviderYard;
	readonly endpoint: URL;
	readonly resourceType: string;
	readonly request?: EndpointRequest;
}

interface CheckoutOffer extends BudgetServiceOffer<ProviderYard> {
	readonly resourceType: string;
	readonly get: () => Promise<Response>;
}

const microsPerDollar = 1_000_000;
const isDollarAmount = Schema.is(
	Schema.Number.check(
		Schema.isGreaterThanOrEqualTo(0),
		Schema.makeFilter((dollars) =>
			Number.isSafeInteger(dollars * microsPerDollar),
		),
	),
);

function dollarsToMicros(
	yard: ProviderYard,
	key: "monthlyEstimate" | "initialCredit",
) {
	const amount =
		yard.properties[key] ?? (key === "initialCredit" ? 0 : undefined);
	if (!isDollarAmount(amount)) {
		throw new Error(
			`${yard.name} requires a non-negative dollar amount for ${key}`,
		);
	}
	return amount * microsPerDollar;
}

function requestEndpoint(endpoint: string | URL, method: "GET" | "HEAD") {
	return fetch(endpoint, {
		method,
		redirect: "error",
		signal: AbortSignal.timeout(5000),
	});
}

async function checkoutOffer({
	yard,
	endpoint,
	resourceType,
	request = requestEndpoint,
}: CheckoutDeployment): Promise<CheckoutOffer> {
	if (
		!["http:", "https:"].includes(endpoint.protocol) ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash
	) {
		throw new Error(
			"Checkout requires an HTTP(S) endpoint without embedded credentials, a query or a fragment",
		);
	}
	const healthy = await request(endpoint, "HEAD").then(
		(result) => result.ok,
		() => false,
	);
	return {
		target: yard,
		resourceType,
		get: () => request(endpoint, "GET"),
		endpointUrl: endpoint.href,
		estimatedMonthlyCostMicros: dollarsToMicros(yard, "monthlyEstimate"),
		remainingCreditsMicros: dollarsToMicros(yard, "initialCredit"),
		healthy,
	};
}

export async function routeCheckout(
	deployments: readonly CheckoutDeployment[],
	log: (line: string) => void = console.log,
) {
	const offers = await Promise.all(deployments.map(checkoutOffer));
	for (const offer of offers) {
		log(
			`  ${offer.target.name} (${offer.resourceType})  ${offer.endpointUrl}  ${offer.healthy ? "ready" : "unavailable"}`,
		);
	}

	let route: CheckoutOffer | { refusal: string } = {
		refusal: "no-route",
	};
	const gateway = createServer(async (request, response) => {
		if (request.url !== "/checkout") {
			response.writeHead(404).end();
			return;
		}
		if (request.method !== "GET") {
			response.writeHead(405, { Allow: "GET" }).end();
			return;
		}
		if ("refusal" in route) {
			response.writeHead(503).end(route.refusal);
			return;
		}
		try {
			const upstream = await route.get();
			const body = await upstream.text();
			response.writeHead(upstream.status).end(body);
		} catch {
			response.writeHead(502).end("upstream-unavailable");
		}
	});
	gateway.listen(0, "127.0.0.1");
	await once(gateway, "listening");
	try {
		const { port } = gateway.address() as AddressInfo;
		const url = new URL(`http://127.0.0.1:${port}/checkout`);
		log(`Gateway ${url.href}`);
		for (const { cap, useCredits } of [
			{ cap: 5, useCredits: true },
			{ cap: 5, useCredits: false },
			{ cap: 2, useCredits: false },
		]) {
			const priced = offers.map((offer) => ({
				...offer,
				remainingCreditsMicros: useCredits ? offer.remainingCreditsMicros : 0,
			}));
			log(`\nMonthly cap $${cap}`);
			for (const offer of priced) {
				log(
					`  ${offer.target.name}: $${offer.estimatedMonthlyCostMicros / microsPerDollar} estimate, $${offer.remainingCreditsMicros / microsPerDollar} credit`,
				);
			}
			try {
				const decision = selectBudgetTarget({
					offers: priced,
					budgetCeilingMicros: cap * microsPerDollar,
				});
				route = decision.selected;
				log(
					`  ${decision.selected.target.name} at $${decision.netCostMicros / microsPerDollar} net · ${decision.reason}`,
				);
				log(`  Upstream ${route.endpointUrl}`);
			} catch (error) {
				if (!(error instanceof BudgetRouterError)) throw error;
				route = { refusal: error.reason };
				log(`  Route refused: ${error.reason}`);
			}
			const response = await fetch(url);
			log(`  GET /checkout -> ${response.status} ${await response.text()}`);
		}
	} finally {
		await gateway[Symbol.asyncDispose]();
	}
}

if (import.meta.main) {
	const { default: station } = await import("./checkout.station.js");
	const { withCheckoutDeployments } = await import("./checkout-deployment.js");
	const { checkoutLocalTransports } = await import(
		"./checkout/local-transports.js"
	);
	console.log(`Station ${station.name} · deploying checkout with Alchemy`);
	await withCheckoutDeployments(
		station.yards,
		routeCheckout,
		checkoutLocalTransports,
	);
}
