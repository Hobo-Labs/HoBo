import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type HttpTransport, parseRoutingPlan } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	chaosTransport,
	fetchFromTransport,
	pactBackedTransport,
	runStepFailures,
	stepFailureViolations,
} from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import {
	type CloudflareTrafficRoutingOptions,
	createCloudflareTrafficRouting,
} from "../src/traffic-routing.js";

interface Resource {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly origins?: readonly { readonly address: string }[];
}

const PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-cloudflare-load-balancing.pact.json",
		import.meta.url,
	),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);
const SERVICE = "checkout.example.test";
const OWNER_POOL: Resource = {
	id: "owner-pool",
	name: "hobo-backend-0",
	description: "owner",
	origins: [{ address: "origin-0.example.test" }],
};
const OWNER_LOAD_BALANCER: Resource = {
	id: "owner-lb",
	name: "other.example.test",
	description: "owner",
};
const OWNED_BY_OWNER = [
	"pool origin-0.example.test by owner",
	"load balancer other.example.test by owner",
];
const ONE_ROUTE = [
	"pool origin-0.example.test by HoBo",
	"pool origin-1.example.test by HoBo",
	`load balancer ${SERVICE} by HoBo`,
];

function planFor(planId = "plan:checkout", split = [80, 20]) {
	const backends = split.map((weight, index) => ({
		id: `backend:${index}`,
		service: "checkout",
		endpoint: `https://origin-${index}.example.test`,
		weight,
	}));
	return parseRoutingPlan({
		planId,
		intent: {
			service: SERVICE,
			tenantId: "tenant-a",
			rules: [{ backends, weightStrategy: "static" }],
		},
		backends,
		createdAt: "2026-12-19T00:00:00.000Z",
	});
}

function stored(body: string | undefined, id: string): Resource {
	const { name, description, origins }: Resource = JSON.parse(body ?? "{}");
	return { id, name, description, origins };
}

function cloudflare(pageLimit = 100) {
	const pools = [OWNER_POOL];
	const loadBalancers = [OWNER_LOAD_BALANCER];
	const contract = pactBackedTransport(PACT);
	const writes: string[] = [];
	let minted = 0;
	const transport: HttpTransport = async (request) => {
		const { method, body } = request;
		const url = new URL(request.url);
		if (pageLimit === 100) await contract.transport(request);
		const [, tail] = url.pathname.split("/load_balancers");
		const isPool = tail?.startsWith("/pools") === true;
		const resources = isPool ? pools : loadBalancers;
		const id = tail?.replace("/pools", "").slice(1);
		const answer = (
			result: Partial<Resource> | readonly Resource[],
			status = 200,
			info = {},
		) => ({
			status,
			headers: {},
			body: JSON.stringify({ success: status < 300, result, ...info }),
		});
		if (method !== "GET") writes.push(`${method} ${id ?? ""}`.trim());
		if (method === "GET") {
			const size = Math.min(
				Number(url.searchParams.get("per_page")),
				pageLimit,
			);
			const page = Number(url.searchParams.get("page") ?? 1);
			const rows = resources.slice((page - 1) * size, page * size);
			return answer(rows, 200, {
				result_info: {
					page,
					per_page: size,
					count: rows.length,
					total_count: resources.length,
					total_pages: Math.ceil(resources.length / size),
				},
			});
		}
		if (method === "POST") {
			minted += 1;
			const resource = stored(body, isPool ? `pool-${minted}` : "lb-1");
			resources.push(resource);
			return answer(resource);
		}
		const index = resources.findIndex((resource) => resource.id === id);
		if (index < 0) return answer({}, 404);
		if (method === "DELETE") resources.splice(index, 1);
		else resources[index] = stored(body, id ?? "");
		return answer({ id });
	};
	const owner = ({ description }: Resource) =>
		description?.startsWith("hobo-managed route ") ? "HoBo" : description;
	return {
		transport,
		pools,
		loadBalancers,
		writes,
		contract,
		inventory: () => [
			...pools.map(
				(pool) =>
					`pool ${pool.origins?.map(({ address }) => address)} by ${owner(pool)}`,
			),
			...loadBalancers.map(
				(balancer) => `load balancer ${balancer.name} by ${owner(balancer)}`,
			),
		],
	};
}

function routingOver(
	transport: HttpTransport,
	options: Partial<CloudflareTrafficRoutingOptions> = {},
) {
	return createCloudflareTrafficRouting({
		apiToken: "test-token",
		zoneId: "zone-a",
		accountId: "account-a",
		fetchImpl: fetchFromTransport(transport),
		...options,
	});
}

function routed(options: Partial<CloudflareTrafficRoutingOptions> = {}) {
	const world = cloudflare();
	return { world, routing: routingOver(world.transport, options) };
}

describe("Cloudflare routes across a failure at any step", () => {
	it.each([100, 1])(
		"leaves one of each resource and the owner's untouched with pages of %i",
		async (pageLimit) => {
			const worlds: ReturnType<typeof cloudflare>[] = [];
			const results = await runStepFailures({
				label: "Cloudflare route",
				world: () => {
					const world = cloudflare(pageLimit);
					worlds.push(world);
					return world;
				},
				startProcess: ({ transport }) => {
					const routing = routingOver(transport);
					return async () => {
						const { realized, notes } = await routing.apply(planFor());
						if (realized !== "full") throw new Error(notes.join("; "));
					};
				},
				expected: [...OWNED_BY_OWNER, ...ONE_ROUTE],
			});
			expect(stepFailureViolations(results)).toEqual([]);
			expect(
				worlds.flatMap(({ contract }) => contract.fidelityViolations()),
			).toEqual([]);
		},
	);
});

describe("Cloudflare route ownership", () => {
	it.each<[string, string[], (world: ReturnType<typeof cloudflare>) => void]>([
		[
			"an owner's load balancer on the hostname",
			["load-balancer-conflict"],
			({ loadBalancers }) => {
				loadBalancers.push({ id: "lb-2", name: SERVICE, description: "" });
			},
		],
		[
			"a pool whose origin was changed",
			["pool-conflict:backend:0"],
			({ pools }) => {
				pools.splice(1, 1, {
					...(pools[1] ?? OWNER_POOL),
					origins: [{ address: "203.0.113.9" }],
				});
			},
		],
		[
			"a pool whose marker was removed",
			["pool-conflict:backend:0"],
			({ pools }) => {
				pools.splice(1, 1, { ...(pools[1] ?? OWNER_POOL), description: "" });
			},
		],
	])("writes nothing over %s", async (_name, unmet, disturb) => {
		const { world, routing } = routed();
		await routing.apply(planFor());
		world.loadBalancers.splice(1, 1);
		disturb(world);
		world.writes.length = 0;
		await expect(
			routingOver(world.transport).apply(planFor()),
		).resolves.toMatchObject({ realized: "none", unmet });
		expect(world.writes).toEqual([]);
	});

	it("moves one load balancer through a cutover and keeps it when an earlier step is revoked", async () => {
		const { world, routing } = routed({ deleteCreatedPoolsOnRevoke: true });
		const first = planFor("cutover:p10", [90, 10]);
		const second = planFor("cutover:p50", [50, 50]);
		await routing.apply(first);
		await routing.apply(second);
		await expect(routing.revoke(first.planId)).resolves.toMatchObject({
			ok: true,
			notes: ["routing plan cutover:p50 serves this route"],
		});
		expect(world.inventory()).toHaveLength(OWNED_BY_OWNER.length + 3);
		await expect(routing.revoke(second.planId)).resolves.toMatchObject({
			ok: true,
		});
		expect(world.inventory()).toEqual(OWNED_BY_OWNER);
	});
});

describe("Cloudflare route revocation", () => {
	it.each([
		[true, []],
		[false, ONE_ROUTE.slice(0, 2)],
	])(
		"removes the pools HoBo created only when asked: %s",
		async (deleteCreatedPoolsOnRevoke, kept) => {
			const { world, routing } = routed({ deleteCreatedPoolsOnRevoke });
			const plan = planFor();
			await routing.apply(plan);
			await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
				ok: true,
			});
			expect(world.inventory()).toEqual([
				OWNED_BY_OWNER[0],
				...kept,
				OWNED_BY_OWNER[1],
			]);
		},
	);

	it.each<ChaosInjection>(
		[0, 1, 2, 3].flatMap((at) => [
			{ at, fault: "network-error" },
			{ at, fault: "malformed-body" },
		]),
	)("finishes on retry after $fault at request $at", async (injection) => {
		const world = cloudflare();
		let active = world.transport;
		const routing = routingOver((request) => active(request), {
			deleteCreatedPoolsOnRevoke: true,
		});
		const plan = planFor();
		await routing.apply(plan);
		active = chaosTransport(world.transport, [injection]).transport;
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: false,
		});
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: true,
		});
		expect(world.inventory()).toEqual(OWNED_BY_OWNER);
	});
});
