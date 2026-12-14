import { once } from "node:events";
import { createServer } from "node:http";
import {
	BudgetRouterError,
	type BudgetServiceOffer,
	selectBudgetTarget,
} from "@hobo/economics-backend-routing";
import type { ProviderYard } from "@hobo/stations/yard";
import { isString } from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { CheckoutDeployment as Deployment } from "./checkout-deployment.js";

export type CheckoutDeployment = Deployment<ProviderYard>;

interface CheckoutOffer extends BudgetServiceOffer<ProviderYard> {
	readonly isReady: () => Promise<boolean>;
	readonly get: () => Promise<{ status: number; body: string }>;
}

const microsPerDollar = 1_000_000;
const healthWindowMs = 5_000;
const minSavingsToSwitchMicros = microsPerDollar;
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

function checkoutOffer(
	{
		yard,
		endpoint,
		resourceType,
		request = requestEndpoint,
	}: CheckoutDeployment,
	log: (line: string) => void,
) {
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
	const monthlyCost = dollarsToMicros(yard, "monthlyEstimate");
	const initialCredit = dollarsToMicros(yard, "initialCredit");
	let health = { ready: false, validUntil: 0 };
	const read = async () => {
		const upstream = await request(endpoint, "GET");
		return { status: upstream.status, body: await upstream.text() };
	};
	const get = async () => {
		const result = await read().catch(() => ({
			status: 502,
			body: "upstream-unavailable",
		}));
		if (result.status >= 500) {
			health = { ready: false, validUntil: performance.now() + healthWindowMs };
			log(`  ${yard.name} unavailable after GET (${result.status})`);
		}
		return result;
	};
	const isReady = async () => {
		const previous = health;
		if (performance.now() >= previous.validUntil) {
			const ready = await request(endpoint, "HEAD").then(
				(result) => result.ok,
				() => false,
			);
			if (health !== previous) return health.ready;
			health = { ready, validUntil: performance.now() + healthWindowMs };
			log(
				`  ${yard.name} (${resourceType})  ${endpoint.href}  ${ready ? "ready" : "unavailable"}`,
			);
		}
		return health.ready;
	};
	return async (useCredits: boolean): Promise<CheckoutOffer> => {
		await isReady();
		return {
			target: yard,
			get,
			isReady,
			endpointUrl: endpoint.href,
			estimatedMonthlyCostMicros: monthlyCost,
			remainingCreditsMicros: useCredits ? initialCredit : 0,
			get healthy() {
				return health.ready;
			},
		};
	};
}

type Budget = { readonly cap: number; readonly useCredits: boolean };

export async function withCheckoutGateway(
	deployments: readonly CheckoutDeployment[],
	log: (line: string) => void,
	use: (url: URL, setBudget: (budget: Budget) => void) => Promise<void>,
) {
	const offers = deployments.map((deployment) =>
		checkoutOffer(deployment, log),
	);
	let incumbent: ProviderYard | undefined;
	let budget: Budget | undefined;
	const gateway = createServer(async (request, response) => {
		if (request.url !== "/checkout") {
			response.writeHead(404).end();
			return;
		}
		if (request.method !== "GET") {
			response.writeHead(405, { Allow: "GET" }).end();
			return;
		}
		if (!budget) {
			response.writeHead(503).end("no-route");
			return;
		}
		const activeBudget = budget;
		const { cap, useCredits } = activeBudget;
		try {
			const priced = await Promise.all(
				offers.map((offer) => offer(useCredits)),
			);
			log(`\nMonthly cap $${cap}`);
			for (const offer of priced) {
				log(
					`  ${offer.target.name}: $${offer.estimatedMonthlyCostMicros / microsPerDollar} estimate, $${offer.remainingCreditsMicros / microsPerDollar} credit`,
				);
			}
			if (budget !== activeBudget) {
				response.writeHead(503).end("budget-changed");
				return;
			}
			const policy = {
				offers: priced,
				budgetCeilingMicros: cap * microsPerDollar,
				minSavingsToSwitchMicros,
			};
			const decision = selectBudgetTarget(
				incumbent ? { ...policy, incumbent } : policy,
			);
			incumbent = decision.selected.target;
			log(
				`  ${incumbent.name} at $${decision.netCostMicros / microsPerDollar} net · ${decision.reason}`,
			);
			log(`  Upstream ${decision.selected.endpointUrl}`);
			let upstream = await decision.selected.get();
			if (
				upstream.status >= 500 &&
				decision.fallback &&
				(await decision.fallback.isReady()) &&
				budget === activeBudget
			) {
				incumbent = decision.fallback.target;
				log(`  Retry GET on ${incumbent.name}`);
				log(`  Upstream ${decision.fallback.endpointUrl}`);
				upstream = await decision.fallback.get();
			}
			response.writeHead(upstream.status).end(upstream.body);
		} catch (error) {
			if (error instanceof BudgetRouterError) {
				log(`  Route refused: ${error.reason}`);
				response.writeHead(503).end(error.reason);
				return;
			}
			response.writeHead(502).end("upstream-unavailable");
		}
	});
	gateway.listen(0, "127.0.0.1");
	await once(gateway, "listening");
	try {
		const address = gateway.address();
		if (!address || isString(address))
			throw new Error("Expected a TCP listener");
		const url = new URL(`http://127.0.0.1:${address.port}/checkout`);
		log(`Gateway ${url.href}`);
		await use(url, (next) => {
			budget = { ...next };
		});
	} finally {
		await gateway[Symbol.asyncDispose]();
	}
}

export async function routeCheckout(
	deployments: readonly CheckoutDeployment[],
	log: (line: string) => void = console.log,
) {
	await withCheckoutGateway(deployments, log, async (url, setBudget) => {
		for (const budget of [
			{ cap: 5, useCredits: true },
			{ cap: 5, useCredits: false },
			{ cap: 2, useCredits: false },
		]) {
			setBudget(budget);
			const response = await fetch(url);
			log(`  GET /checkout -> ${response.status} ${await response.text()}`);
		}
	});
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
