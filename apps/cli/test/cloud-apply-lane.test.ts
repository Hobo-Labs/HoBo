import {
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { describe, expect, it } from "vitest";

import {
	type CloudApplyReceipt,
	cloudResourceName,
	parseSpendLimit,
	runCloudApplyLane,
} from "./support/cloud-apply-lane.js";
import {
	CLOUD_PROVIDERS,
	type CloudProvider,
} from "./support/cloud-apply-providers.js";

const RUN = "0a1b2c3d";
const NAME = cloudResourceName(RUN);
const SUBSCRIPTION = "00000000-0000-0000-0000-000000000000";
const SECRET = "lane-material";

const SETTINGS = new Map([
	["HOBO_AWS_LIVE_REGION", "us-east-1"],
	["HOBO_GCP_LIVE_PROJECT_ID", "lane-project"],
	["HOBO_GCP_LIVE_REGION", "europe-west1"],
	["HOBO_AZURE_LIVE_SUBSCRIPTION_ID", SUBSCRIPTION],
	["HOBO_AZURE_LIVE_RESOURCE_GROUP", "lane-group"],
	["HOBO_AZURE_LIVE_LOCATION", "westeurope"],
	["HOBO_DIGITALOCEAN_LIVE_REGION", "fra1"],
	["HOBO_DIGITALOCEAN_LIVE_SIZE", "s-1vcpu-512mb-10gb"],
	["HOBO_HETZNER_LIVE_LOCATION", "fsn1"],
	["HOBO_HETZNER_LIVE_SERVER_TYPE", "cx23"],
	["HOBO_HOSTINGER_LIVE_ORDER_ID", "1234"],
	["HOBO_HOSTINGER_LIVE_DOMAIN", "lane.example.com"],
]);

interface Call {
	readonly method: string;
	readonly url: URL;
	readonly text: string;
	readonly body: JsonObject;
}

type Reply = readonly [status: number, body?: JsonValue];

interface World {
	resource: JsonObject | undefined;
	creates: number;
	deletes: number;
}

type Cloud = (world: World, call: Call) => Reply;

const xml = (root: string, inner: string) =>
	`<?xml version="1.0"?><${root}>${inner}</${root}>`;

function aws(world: World, { method, url, text }: Call): Reply {
	if (url.hostname === "pricing.us-east-1.amazonaws.com")
		return [
			200,
			{
				products: {
					LANE: {
						sku: "LANE",
						attributes: {
							group: "S3-API-Tier1",
							usagetype: "Requests-Tier1",
						},
					},
				},
				terms: {
					OnDemand: {
						LANE: {
							"LANE.TERM": {
								priceDimensions: {
									"LANE.TERM.RATE": { pricePerUnit: { USD: "0.0000050000" } },
								},
							},
						},
					},
				},
			},
		];
	if (method === "PUT" && url.search === "") {
		world.creates += 1;
		world.resource = { tags: text };
		return [200];
	}
	if (!world.resource) return [404, xml("Error", "<Code>NoSuchBucket</Code>")];
	if (method === "PUT") {
		world.resource = { ...world.resource, [url.search]: true };
		return [200];
	}
	if (method === "DELETE") {
		world.deletes += 1;
		world.resource = undefined;
		return [204];
	}
	const done = world.resource[url.search] === true;
	switch (url.search) {
		case "?location":
			return [200, xml("LocationConstraint", "")];
		case "?versioning":
			return [
				200,
				xml("VersioningConfiguration", done ? "<Status>Enabled</Status>" : ""),
			];
		case "?publicAccessBlock":
			return done
				? [
						200,
						xml(
							"PublicAccessBlockConfiguration",
							"<BlockPublicAcls>true</BlockPublicAcls>",
						),
					]
				: [404, xml("Error", "<Code>None</Code>")];
		default:
			return [
				200,
				xml(
					"Tagging",
					`<TagSet>${/<Tag>.*<\/Tag>/u.exec(String(world.resource.tags))?.[0]}</TagSet>`,
				),
			];
	}
}

function gcp(world: World, { method, body }: Call): Reply {
	const scope = "projects/lane-project/locations/europe-west1";
	const name = `${scope}/services/${NAME}`;
	const operation = { name: `${scope}/operations/lane`, done: true };
	if (method === "POST") {
		world.creates += 1;
		world.resource = {
			...body,
			name,
			generation: "1",
			observedGeneration: "1",
			terminalCondition: { state: "CONDITION_SUCCEEDED" },
		};
		return [200, operation];
	}
	if (!world.resource) return [404, {}];
	if (method === "DELETE") {
		world.deletes += 1;
		world.resource = undefined;
		return [200, operation];
	}
	return [200, world.resource];
}

function azure(world: World, { method, url, body }: Call): Reply {
	if (url.hostname === "prices.azure.com")
		return [200, { Items: [{ unitOfMeasure: "1M", retailPrice: 0.305 }] }];
	if (method === "PUT") {
		world.creates += 1;
		world.resource = {
			...body,
			properties: {
				...(body.properties as JsonObject),
				provisioningState: "Succeeded",
			},
		};
		return [200, world.resource];
	}
	if (!world.resource) return [404, {}];
	if (method === "DELETE") {
		world.deletes += 1;
		world.resource = undefined;
		return [204];
	}
	return [200, world.resource];
}

function digitalocean(world: World, { method, url, body }: Call): Reply {
	if (url.pathname === "/v2/sizes")
		return [
			200,
			{
				sizes: [
					{
						slug: "s-1vcpu-512mb-10gb",
						vcpus: 1,
						memory: 512,
						disk: 10,
						price_hourly: 0.00595,
						price_monthly: 4,
						available: true,
						regions: ["fra1"],
					},
				],
			},
		];
	if (method === "POST") {
		world.creates += 1;
		world.resource = {
			id: 42,
			name: NAME,
			tags: body.tags ?? [],
			status: "active",
			size_slug: body.size ?? "",
			region: { slug: "fra1" },
			image: { slug: body.image ?? "" },
		};
		return [202, { droplet: world.resource }];
	}
	if (method === "DELETE") {
		world.deletes += 1;
		world.resource = undefined;
		return [204];
	}
	if (/\/droplets\/\d+$/u.test(url.pathname))
		return world.resource ? [200, { droplet: world.resource }] : [404, {}];
	return [200, { droplets: world.resource ? [world.resource] : [] }];
}

function hetzner(world: World, { method, url, body }: Call): Reply {
	const prices = (gross: string) => [
		{ location: "nbg1", price_hourly: { net: "9", gross: "9" } },
		{ location: "fsn1", price_hourly: { net: "0", gross } },
	];
	if (url.pathname === "/v1/pricing")
		return [
			200,
			{
				pricing: {
					currency: "EUR",
					server_types: [{ name: "cx23", prices: prices("0.0060") }],
					primary_ips: [{ type: "ipv4", prices: prices("0.0010") }],
				},
			},
		];
	if (method === "POST") {
		world.creates += 1;
		world.resource = {
			id: 42,
			name: NAME,
			labels: body.labels ?? {},
			status: "running",
			server_type: { name: "cx23" },
			datacenter: { location: { name: "fsn1" } },
			image: { name: "ubuntu-24.04" },
		};
		return [
			201,
			{
				server: world.resource,
				action: { id: 1, status: "running", command: "create_server" },
			},
		];
	}
	if (method === "DELETE") {
		world.deletes += 1;
		world.resource = undefined;
		return [200, { action: { id: 2, status: "running" } }];
	}
	if (/\/servers\/\d+$/u.test(url.pathname))
		return world.resource ? [200, { server: world.resource }] : [404, {}];
	return [200, { servers: world.resource ? [world.resource] : [] }];
}

function hostinger(world: World, { method, url, body }: Call): Reply {
	if (url.pathname === "/api/hosting/v1/onboardings")
		return [200, [{ domain: "lane.example.com", status: "completed" }]];
	if (method === "POST") {
		world.creates += 1;
		world.resource = { ...body, is_enabled: true, username: "u1" };
		return [200, { message: "ok" }];
	}
	if (method === "DELETE") {
		world.deletes += 1;
		world.resource = undefined;
		return [200, { message: "ok" }];
	}
	return [200, { data: world.resource ? [world.resource] : [] }];
}

const CLOUDS = new Map(
	[aws, gcp, azure, digitalocean, hetzner, hostinger].map(
		(cloud) => [cloud.name, cloud] as const,
	),
);

function start(
	provider: CloudProvider,
	{
		limit = "1",
		report,
		existing,
		wrap = (cloud: Cloud): Cloud => cloud,
	}: {
		limit?: string;
		report?: (detail: string) => void;
		existing?: JsonObject;
		wrap?: (cloud: Cloud) => Cloud;
	} = {},
) {
	const cloud = CLOUDS.get(provider.slug);
	if (!cloud) throw new Error(`no fake for ${provider.slug}`);
	const answer = wrap(cloud);
	const world: World = { resource: existing, creates: 0, deletes: 0 };
	let time = Date.UTC(2026, 11, 27);
	const deps = {
		now: () => time,
		sleep: async (ms: number) => {
			time += ms;
		},
	};
	const reports: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const text = await request.text();
		const [status, body] = answer(world, {
			method: request.method,
			url: new URL(request.url),
			text,
			body: text.startsWith("{") ? parseJsonObject(text) : {},
		});
		return new Response(
			status === 204
				? null
				: isJsonString(body)
					? body
					: JSON.stringify(body ?? {}),
			{ status, headers: { "content-type": "application/json" } },
		);
	};
	const receipt: Promise<CloudApplyReceipt> = runCloudApplyLane(
		RUN,
		provider.open({
			read: (variable) => SETTINGS.get(variable) ?? "",
			secret: () => SECRET,
			deps: { ...deps, fetchImpl },
		}),
		parseSpendLimit(provider.limitVariable, limit, provider.currency),
		{ ...deps, report: report ?? ((detail) => reports.push(detail)) },
	);
	return { world, receipt, reports };
}

function named(slug: string): CloudProvider {
	const provider = CLOUD_PROVIDERS.find((entry) => entry.slug === slug);
	if (!provider) throw new Error(`no provider ${slug}`);
	return provider;
}

const QUOTES = new Map([
	["aws", 10_000],
	["gcp", 363_600],
	["azure", 305_000],
	["digitalocean", 11_900],
	["hetzner", 14_000],
	["hostinger", 0],
]);

describe("cloud apply lane", () => {
	it.each(CLOUD_PROVIDERS)(
		"applies, reads back and destroys on $slug",
		async (provider) => {
			const { world, receipt, reports } = start(provider);
			const result = await receipt;
			expect(reports).toEqual([]);
			expect(result).toMatchObject({
				quoted: { micros: QUOTES.get(provider.slug) },
				applied: true,
				readBack: true,
				reapplied: "noop",
				cleanup: { remaining: 0 },
			});
			expect(result.failure).toBeUndefined();
			expect(world).toEqual({ resource: undefined, creates: 1, deletes: 1 });
			expect(JSON.stringify(result)).not.toContain(SECRET);
			expect(JSON.stringify(result)).not.toContain(SUBSCRIPTION);
		},
	);

	it.each(CLOUD_PROVIDERS.filter(({ slug }) => slug !== "hostinger"))(
		"creates nothing over the limit on $slug",
		async (provider) => {
			const { world, receipt } = start(provider, { limit: "0.000001" });
			expect(await receipt).toMatchObject({
				applied: false,
				failure:
					"the quoted cost is over the spending limit; nothing was created",
				cleanup: { remaining: 0 },
			});
			expect(world.creates).toBe(0);
		},
	);

	it.each([
		["digitalocean", { size_slug: "unquoted" }],
		["digitalocean", { region: { slug: "wrong" } }],
		["hetzner", { server_type: { name: "unquoted" } }],
		["hetzner", { datacenter: { location: { name: "wrong" } } }],
	] as const)(
		"rejects a running %s server outside the quote (%j)",
		async (slug, drift) => {
			const { world, receipt } = start(named(slug), {
				wrap: (cloud) => (state, call) => {
					if (state.resource && call.method === "GET")
						state.resource = { ...state.resource, ...drift };
					return cloud(state, call);
				},
			});
			expect(await receipt).toMatchObject({
				readBack: false,
				failure: expect.stringContaining("quote"),
				cleanup: { remaining: 0 },
			});
			expect(world.deletes).toBe(1);
		},
	);

	it("does not accept a disabled website after onboarding", async () => {
		const { world, receipt } = start(named("hostinger"), {
			wrap: (cloud) => (state, call) => {
				if (state.resource)
					state.resource = { ...state.resource, is_enabled: false };
				return cloud(state, call);
			},
		});
		expect(await receipt).toMatchObject({
			readBack: false,
			cleanup: { remaining: 0 },
		});
		expect(world.deletes).toBe(1);
	});

	it.each([{ order_id: 9999 }, { username: "replacement" }])(
		"refuses a replacement website under the same domain (%j)",
		async (change) => {
			const { world, receipt } = start(named("hostinger"), {
				wrap: (cloud) => (state, call) => {
					if (call.url.pathname.endsWith("/onboardings") && state.resource)
						state.resource = { ...state.resource, ...change };
					return cloud(state, call);
				},
			});
			expect((await receipt).cleanup.remaining).toBe(1);
			expect(world.deletes).toBe(0);
			expect(world.resource).toMatchObject(change);
		},
	);

	it.each([
		{ sites: [{ domain: "example.com" }] },
		{ sites: {} },
		{ sites: { data: [], links: { next: "page2" } } },
		{ sites: { data: [{}] } },
	])(
		"requires evidence that the parent website is absent (%j)",
		async ({ sites }) => {
			const { world, receipt } = start(named("hostinger"), {
				wrap: (cloud) => (state, call) =>
					call.url.searchParams.get("domain") === "example.com"
						? [200, sites]
						: cloud(state, call),
			});
			expect((await receipt).failure).toBeDefined();
			expect(world.creates).toBe(0);
		},
	);

	it("cleans up even when the failure reporter throws", async () => {
		const { world, receipt } = start(named("hetzner"), {
			report: () => {
				throw new Error("report unavailable");
			},
			wrap: (cloud) => (state, call) => {
				const reply = cloud(state, call);
				return call.method === "POST" ? [504, {}] : reply;
			},
		});
		expect(await receipt).toMatchObject({
			applied: false,
			cleanup: { remaining: 0 },
		});
		expect(world.deletes).toBe(1);
	});

	it("does not create a second website when the reapply cannot see the first", async () => {
		let checked = false;
		const { world, receipt } = start(named("hostinger"), {
			wrap: (cloud) => (state, call) => {
				if (call.url.pathname.endsWith("/onboardings")) checked = true;
				else if (checked && call.method === "GET") {
					checked = false;
					return [200, { data: [] }];
				}
				return cloud(state, call);
			},
		});
		expect(await receipt).toMatchObject({
			applied: true,
			readBack: true,
			failure: expect.any(String),
			cleanup: { remaining: 0 },
		});
		expect(world).toEqual({ resource: undefined, creates: 1, deletes: 1 });
	});

	it("leaves a website it did not create alone", async () => {
		const existing = { domain: "lane.example.com", is_enabled: true };
		const { world, receipt } = start(named("hostinger"), { existing });
		expect(await receipt).toMatchObject({
			applied: false,
			failure: "RESOLVER_OWNERSHIP_UNPROVEN",
		});
		expect(world).toEqual({ resource: existing, creates: 0, deletes: 0 });
	});

	it("leaves a website alone that appeared before its create was refused", async () => {
		const existing = { domain: "lane.example.com", is_enabled: true };
		const { world, receipt } = start(named("hostinger"), {
			wrap: (cloud) => (state, call) => {
				if (call.method !== "POST") return cloud(state, call);
				state.resource = existing;
				return [422, {}];
			},
		});
		expect(await receipt).toMatchObject({
			applied: false,
			failure: "RESOLVER_PROVIDER_REJECTED",
		});
		expect(world).toEqual({ resource: existing, creates: 0, deletes: 0 });
	});

	it("leaves a website alone when its own create was never confirmed", async () => {
		const existing = { domain: "lane.example.com", is_enabled: true };
		const { world, receipt } = start(named("hostinger"), {
			wrap: (cloud) => (state, call) => {
				if (call.method !== "POST") return cloud(state, call);
				state.resource = existing;
				return [500, {}];
			},
		});
		expect((await receipt).cleanup).toEqual({
			remaining: 1,
			failure: expect.stringContaining("by hand"),
		});
		expect(world.resource).toEqual(existing);
	});

	it("refuses a subdomain of a website the account already has", async () => {
		const { world, receipt } = start(named("hostinger"), {
			wrap: (cloud) => (state, call) =>
				call.url.searchParams.get("domain") === "example.com"
					? [200, { data: [{ domain: "example.com" }] }]
					: cloud(state, call),
		});
		expect((await receipt).failure).toContain("is a subdomain of a site");
		expect(world.creates).toBe(0);
	});

	it.each([
		[
			"gcp",
			"the service did not start",
			{ terminalCondition: { state: "CONDITION_FAILED" } },
		],
		[
			"azure",
			"the account is not serverless",
			{ properties: { provisioningState: "Succeeded", capabilities: [] } },
		],
	])("fails and cleans up on %s when %s", async (slug, failure, broken) => {
		const { world, receipt } = start(named(slug), {
			wrap: (cloud) => (state, call) => {
				const reply = cloud(state, call);
				if (call.method !== "DELETE" && state.resource)
					state.resource = { ...state.resource, ...broken };
				return call.method === "GET" && state.resource
					? [200, state.resource]
					: reply;
			},
		});
		expect(await receipt).toMatchObject({
			readBack: false,
			failure,
			cleanup: { remaining: 0 },
		});
		expect(world.resource).toBeUndefined();
	});

	it("refuses a domain Hostinger would list under another spelling", () => {
		for (const domain of ["Lane.example.com", "lane.example.com.", ""])
			expect(() =>
				named("hostinger").open({
					read: () => domain,
					secret: () => SECRET,
					deps: { fetchImpl: fetch, sleep: async () => {}, now: () => 0 },
				}),
			).toThrow("lower-case domain");
	});

	it("deletes by id a Droplet the list does not show yet", async () => {
		const { world, receipt } = start(named("digitalocean"), {
			wrap: (cloud) => (state, call) => {
				const reply = cloud(state, call);
				if (call.url.pathname === "/v2/droplets" && call.method === "GET")
					return [200, { droplets: [] }];
				return reply;
			},
		});
		expect((await receipt).cleanup).toEqual({ remaining: 0 });
		expect(world).toEqual({ resource: undefined, creates: 1, deletes: 1 });
	});

	it("asks for a check by hand when a created server is never found again", async () => {
		const { world, receipt } = start(named("hetzner"), {
			wrap: (cloud) => (state, call) => {
				if (call.method !== "GET" || !state.resource) return cloud(state, call);
				return call.url.pathname === "/v1/servers"
					? [200, { servers: [] }]
					: [404, {}];
			},
		});
		expect((await receipt).cleanup.failure).toContain("by hand");
		expect(world.creates).toBe(1);
	});

	it("asks for a check by hand when a lost create never shows up", async () => {
		const { receipt } = start(named("hetzner"), {
			wrap: (cloud) => (state, call) =>
				call.method === "POST" ? [504, {}] : cloud(state, call),
		});
		expect((await receipt).cleanup).toEqual({
			remaining: 1,
			failure: "nothing was found to delete; check the account by hand",
		});
	});

	it("does not take an unfinished Cosmos DB account for a ready one", async () => {
		const { world, receipt } = start(named("azure"), {
			wrap: (cloud) => (state, call) => {
				const reply = cloud(state, call);
				return call.method !== "DELETE" && state.resource
					? [
							200,
							{
								...state.resource,
								properties: { provisioningState: "Creating" },
							},
						]
					: reply;
			},
		});
		expect(await receipt).toMatchObject({ readBack: false });
		expect(world.resource).toBeUndefined();
	});

	it("removes a server whose create answer was lost", async () => {
		const { world, receipt } = start(named("hetzner"), {
			wrap: (cloud) => (state, call) => {
				const reply = cloud(state, call);
				return call.method === "POST" ? [504, {}] : reply;
			},
		});
		expect(await receipt).toMatchObject({
			applied: false,
			failure: "RESOLVER_PROVIDER_REJECTED",
			cleanup: { remaining: 0 },
		});
		expect(world).toMatchObject({ resource: undefined, creates: 1 });
	});

	it("destroys a server that never becomes ready", async () => {
		const { world, receipt } = start(named("hetzner"), {
			wrap: (cloud) => (state, call) => {
				if (state.resource)
					state.resource = { ...state.resource, status: "starting" };
				return cloud(state, call);
			},
		});
		expect(await receipt).toMatchObject({
			applied: true,
			readBack: false,
			failure: "the resource was not ready in time",
			cleanup: { remaining: 0 },
		});
		expect(world.resource).toBeUndefined();
	});

	it("records a resource it could not remove", async () => {
		const { receipt } = start(named("digitalocean"), {
			wrap: (cloud) => (state, call) =>
				call.method === "DELETE" ? [500, {}] : cloud(state, call),
		});
		expect((await receipt).cleanup).toEqual({
			remaining: 1,
			failure: "RESOLVER_PROVIDER_REJECTED",
		});
	});

	it.each(["", "-1", "1e3", "free", "0.0000001"])(
		"refuses %j as a spending limit",
		(text) => {
			expect(() => parseSpendLimit("LIMIT", text, "USD")).toThrow(
				"LIMIT must be an amount in USD",
			);
		},
	);
});
