import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createServer, type RequestListener, type Server } from "node:http";
import {
	DualCloudBudgetRouterError,
	type DualCloudServiceOffer,
	selectDualCloudBudgetTarget,
} from "@hobo/iac-alchemy/vercel";
import pool from "./checkout.station.js";

const microsPerDollar = 1_000_000;
const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<string> {
	const server = createServer(handler);
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return `http://127.0.0.1:${port}`;
}

async function run() {
	const offers: DualCloudServiceOffer[] = [];
	for (const { providerId } of pool.yards) {
		if (providerId !== "vercel" && providerId !== "cloudflare") {
			throw new Error(`No local hosting offer for ${providerId}`);
		}
		const endpointUrl = await listen((request, response) => {
			response.writeHead(request.url === "/checkout" ? 200 : 404);
			response.end(providerId);
		});
		offers.push({
			provider: providerId,
			backendId: `yard:${providerId}`,
			endpointUrl,
			estimatedMonthlyCostMicros:
				(providerId === "vercel" ? 8 : 3) * microsPerDollar,
			remainingCreditsMicros: 0,
			healthy: (
				await fetch(new URL("/checkout", endpointUrl), { method: "HEAD" })
			).ok,
		});
	}

	let route: { endpoint: string } | { refusal: string } = {
		refusal: "no-route",
	};
	const gateway = await listen(async (request, response) => {
		if (request.url !== "/checkout") {
			response.writeHead(404).end();
			return;
		}
		if ("refusal" in route) {
			response.writeHead(503).end(route.refusal);
			return;
		}
		try {
			const upstream = await fetch(new URL("/checkout", route.endpoint));
			const body = await upstream.text();
			response.writeHead(upstream.status).end(body);
		} catch {
			response.writeHead(502).end("upstream-unavailable");
		}
	});

	console.log(
		`Station Yards: ${offers.map((offer) => offer.backendId).join(", ")}`,
	);
	console.log(
		"Local HTTP backends. Monthly estimates and credits are fixtures.",
	);
	for (const [cap, vercelCredit] of [
		[5, 8],
		[5, 0],
		[2, 0],
	] as const) {
		const priced = offers.map((offer) => ({
			...offer,
			remainingCreditsMicros:
				offer.provider === "vercel" ? vercelCredit * microsPerDollar : 0,
		}));
		console.log(`\nMonthly cap $${cap}`);
		for (const offer of priced) {
			console.log(
				`  ${offer.provider}: $${offer.estimatedMonthlyCostMicros / microsPerDollar} estimate, $${offer.remainingCreditsMicros / microsPerDollar} credit`,
			);
		}
		try {
			const decision = selectDualCloudBudgetTarget({
				offers: priced,
				budgetCeilingMicros: cap * microsPerDollar,
			});
			const selected = priced.find(
				(offer) => offer.backendId === decision.selectedBackendId,
			);
			if (!selected)
				throw new Error("Selected backend is outside the Station pool");
			route = { endpoint: selected.endpointUrl };
			console.log(
				`  Route: ${selected.backendId} ($${decision.netCostMicros / microsPerDollar} net, ${decision.reason})`,
			);
		} catch (error) {
			if (!(error instanceof DualCloudBudgetRouterError)) throw error;
			route = { refusal: error.reason };
			console.log(`  Route refused: ${error.reason}`);
		}
		const response = await fetch(new URL("/checkout", gateway));
		console.log(
			`  GET /checkout -> ${response.status} ${await response.text()}`,
		);
	}
}

try {
	await run();
} finally {
	await Promise.all(servers.map((server) => server[Symbol.asyncDispose]()));
}
