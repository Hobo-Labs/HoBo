import { parseRoutingArea } from "@hobo/core";
import { describe, expect, it } from "vitest";

import {
	type Observation,
	runSteeringLane,
	type SteeringLaneSite,
} from "./support/cloudflare-steering-lane.js";

const SITE: SteeringLaneSite = {
	accountId: "account",
	zoneId: "zone",
	zoneName: "example.test",
	originA: "a.origin.test",
	originB: "b.origin.test",
	area: parseRoutingArea("western-europe", "area"),
	checkRegions: ["ALL_REGIONS"],
};
const TOKEN = "lane-token";
const RTT_MS = { [SITE.originA]: 120, [SITE.originB]: 15 };

interface Resource {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly steering_policy?: string;
	readonly default_pools?: readonly string[];
	readonly region_pools?: Readonly<Record<string, readonly string[]>>;
	readonly country_pools?: Readonly<Record<string, readonly string[]>>;
	readonly monitor?: string;
	readonly expected_codes?: string;
	readonly origins?: readonly { readonly address: string }[];
}

interface WorldOptions {
	readonly ignoresSteering?: boolean;
	readonly refusesSteering?: boolean;
	readonly deleteFailures?: number;
	readonly sameBodies?: boolean;
	readonly country?: string;
}

function createWorld(options: WorldOptions = {}) {
	const loadBalancers = new Map<string, Resource>();
	const pools = new Map<string, Resource>([
		["owned", { id: "owned", name: "production", origins: [] }],
	]);
	const monitors = new Map<string, Resource>();
	const collections = new Map([
		["/zones/zone/load_balancers", loadBalancers],
		["/accounts/account/load_balancers/pools", pools],
		["/accounts/account/load_balancers/monitors", monitors],
	]);
	let clock = 0;
	let ids = 0;
	let deleteFailures = options.deleteFailures ?? 0;

	const answer = (result: Resource) => Response.json({ success: true, result });
	const answerPage = (entries: readonly Resource[], page: number) => {
		const result = entries.slice(page - 1, page);
		return Response.json({
			success: true,
			result,
			result_info: {
				page,
				per_page: 1,
				count: result.length,
				total_count: entries.length,
				total_pages: entries.length,
			},
		});
	};
	const refuse = (status: number) =>
		Response.json({ success: false, result: null }, { status });

	const fetchImpl: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const path = url.pathname.replace("/client/v4", "");
		const method = init?.method ?? "GET";
		expect(new Headers(init?.headers).get("authorization")).toBe(
			`Bearer ${TOKEN}`,
		);
		const whole = collections.get(path);
		if (whole && method === "GET") {
			const page = Number(url.searchParams.get("page") ?? 1);
			return answerPage([...whole.values()], page);
		}
		if (whole && method === "POST") {
			ids += 1;
			const created: Resource = JSON.parse(
				String(init?.body).replace("{", `{"id":"id-${ids}",`),
			);
			if (options.refusesSteering && created.steering_policy === "geo") {
				return refuse(403);
			}
			whole.set(created.id, created);
			return answer(created);
		}
		const split = path.lastIndexOf("/");
		const collection = collections.get(path.slice(0, split));
		const id = path.slice(split + 1);
		const entry = collection?.get(id);
		if (!collection || !entry) return refuse(404);
		if (method === "GET") return answer(entry);
		if (collection === pools && loadBalancers.size > 0) return refuse(412);
		if (collection === monitors && pools.size > 1) return refuse(412);
		if (deleteFailures > 0) {
			deleteFailures -= 1;
			return refuse(500);
		}
		collection.delete(id);
		return answer(entry);
	};

	const answerFrom = (address: string | undefined): Observation | null => {
		const elapsedMs = address === undefined ? undefined : RTT_MS[address];
		if (elapsedMs === undefined) return null;
		return { body: options.sameBodies ? "same" : `body ${address}`, elapsedMs };
	};

	const candidatesOf = (lb: Resource): readonly string[] => {
		const defaults = lb.default_pools ?? [];
		if (options.ignoresSteering) return defaults;
		if (lb.steering_policy === "dynamic_latency") {
			const rtt = (id: string) =>
				RTT_MS[pools.get(id)?.origins?.[0]?.address ?? ""] ??
				Number.POSITIVE_INFINITY;
			return [...defaults].sort((x, y) => rtt(x) - rtt(y));
		}
		return (
			lb.country_pools?.[options.country ?? ""] ??
			lb.region_pools?.WEU ??
			defaults
		);
	};

	return {
		deps: {
			apiToken: TOKEN,
			fetchImpl,
			observe: async (host: string) => {
				const lb = [...loadBalancers.values()].find(
					({ name }) => name === host,
				);
				if (!lb) return answerFrom(host);
				const healthy = candidatesOf(lb).find(
					(id) =>
						monitors.get(pools.get(id)?.monitor ?? "")?.expected_codes ===
						"200",
				);
				return answerFrom(pools.get(healthy ?? "")?.origins?.[0]?.address);
			},
			sleep: async (ms: number) => {
				clock += ms;
			},
			now: () => clock,
		},
		names: () => [
			...[...loadBalancers.values()].map(({ name }) => name),
			...[...pools.values()].map(({ name }) => name),
			...[...monitors.values()].map(({ description }) => description),
		],
	};
}

describe("Cloudflare steering live lane", () => {
	it("settles every scenario on its expected origin and removes only its own resources", async () => {
		const world = createWorld();
		const evidence = await runSteeringLane("run", SITE, world.deps);
		expect(evidence.failure).toBeUndefined();
		expect(
			evidence.scenarios.map(({ scenario, expected, converged }) => [
				scenario,
				expected,
				converged,
			]),
		).toEqual([
			["geography", "a", true],
			["geography-swapped", "b", true],
			["geography-failover", "a", true],
			["latency", "b", true],
		]);
		expect(evidence.offerings).toContain("lb.locality");
		expect(evidence.cleanup).toEqual({ remaining: [] });
		expect(world.names()).toEqual(["production"]);
		const recorded = JSON.stringify(evidence);
		for (const secret of [TOKEN, SITE.originA, SITE.originB, SITE.zoneName]) {
			expect(recorded).not.toContain(secret);
		}
	});

	it("steers a country ahead of the regions around it", async () => {
		const world = createWorld({ country: "GB" });
		const evidence = await runSteeringLane(
			"run",
			{ ...SITE, area: parseRoutingArea("GB", "area") },
			world.deps,
		);
		expect(evidence.scenarios.every(({ converged }) => converged)).toBe(true);
	});

	it("fails every scenario when the provider ignores steering, and still cleans up", async () => {
		const world = createWorld({ ignoresSteering: true });
		const evidence = await runSteeringLane("run", SITE, world.deps);
		expect(evidence.scenarios.map(({ converged }) => converged)).toEqual([
			false,
			false,
			false,
			false,
		]);
		expect(evidence.scenarios[0]?.failure).toBe(
			"did not settle on origin a in 5 minutes",
		);
		expect(world.names()).toEqual(["production"]);
	});

	it("reports an account without the steering entitlement as a failure", async () => {
		const world = createWorld({ refusesSteering: true });
		const evidence = await runSteeringLane("run", SITE, world.deps);
		expect(evidence.scenarios[0]?.failure).toContain("HTTP 403");
		expect(world.names()).toEqual(["production"]);
	});

	it("retries cleanup that the provider refuses", async () => {
		const world = createWorld({ deleteFailures: 3 });
		const evidence = await runSteeringLane("run", SITE, world.deps);
		expect(evidence.cleanup).toEqual({ remaining: [] });
		expect(world.names()).toEqual(["production"]);
	});

	it("names what it could not remove", async () => {
		const world = createWorld({ deleteFailures: Number.POSITIVE_INFINITY });
		const evidence = await runSteeringLane("run", SITE, world.deps);
		expect(evidence.cleanup.remaining).toEqual([
			"hobo-live-run-geography",
			"hobo-live-run-geography-swapped",
			"hobo-live-run-geography-failover",
			"hobo-live-run-latency",
			"hobo-live-run-a",
			"hobo-live-run-b",
			"hobo-live-run-unhealthy",
			"hobo-live-run-passing-monitor",
			"hobo-live-run-failing-monitor",
		]);
		expect(JSON.stringify(evidence)).not.toContain(SITE.zoneName);
	});

	it("creates nothing when the origins cannot be told apart", async () => {
		const world = createWorld({ sameBodies: true });
		const evidence = await runSteeringLane("run", SITE, world.deps);
		expect(evidence.failure).toBe("both origins answer with the same body");
		expect(evidence.scenarios).toEqual([]);
		expect(world.names()).toEqual(["production"]);
	});
});
