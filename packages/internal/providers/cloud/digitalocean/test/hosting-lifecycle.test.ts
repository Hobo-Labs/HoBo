import {
	type HttpTransport,
	parseResolveRequest,
	type TransportResponse,
} from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { afterEach, describe, expect, it } from "vitest";
import {
	createDigitalOceanProvider,
	DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	digitaloceanResolvers,
	readDigitalOceanAccount,
	readDropletSizes,
	readTaggedDroplets,
} from "../src/index.js";
import {
	assertWorldsHonouredThePact,
	DIGITALOCEAN_PACT_TOKEN,
	digitaloceanWorld,
} from "./support/pact-world.js";

afterEach(assertWorldsHonouredThePact);

const resolver = digitaloceanResolvers({
	resolveCredential: async () => DIGITALOCEAN_PACT_TOKEN,
}).find((item) => item.productId === DIGITALOCEAN_DROPLET_PRODUCT_ID);
if (!resolver) throw new Error("droplet resolver missing");
const request = parseResolveRequest({
	ref: {
		slot: "service",
		productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
		logicalId: "api",
		physicalId: "17",
	},
	desired: { name: "api", region: "nyc3" },
	credentialRef: "owner://DIGITALOCEAN_TOKEN",
});
const unpinned = parseResolveRequest({
	...request,
	ref: {
		slot: "service",
		productId: DIGITALOCEAN_DROPLET_PRODUCT_ID,
		logicalId: "api",
	},
});
const json = (status: number, value: JsonValue): TransportResponse => ({
	status,
	headers: {},
	body: JSON.stringify(value),
});

const reading = (transport: HttpTransport) => ({
	transport,
	resolveCredential: async () => DIGITALOCEAN_PACT_TOKEN,
	credentialRef: request.credentialRef,
});

describe("hosting identity and readiness", () => {
	it("does not allocate from a malformed discovery page", async () => {
		const calls: string[] = [];
		const malformedPage: HttpTransport = async (call) => {
			calls.push(call.method);
			return json(200, { droplets: [null] });
		};
		await expect(resolver.reconcile(unpinned, malformedPage)).rejects.toThrow(
			/incomplete collection/i,
		);
		expect(calls).toEqual(["GET"]);
	});
	it("persists markers in native tags and only observes values read from the provider", async () => {
		const artifactDigest = `sha256:${"a".repeat(64)}`,
			owner = `sha256:${"b".repeat(64)}`;
		const input = parseResolveRequest({
			...unpinned,
			desired: {
				...request.desired,
				artifactDigest,
				ownershipRef: `sha256:${"d".repeat(64)}`,
				size: "s-1vcpu-1gb",
				image: "ubuntu-24-04-x64",
			},
			owner,
		});
		const world = digitaloceanWorld(
			"droplets absent before a tagged api create",
			{
				lifecycle: {
					initial: "absent",
					created: "created",
					creates: ["POST /v2/droplets"],
					transitions: {
						"POST /v2/droplets": "created",
						"GET /v2/droplets/17": "tags-removed",
					},
					answers: {
						"tags-removed": {
							"GET /v2/droplets/17":
								"droplets absent before a tagged api create: read droplet 17 after its tags were removed",
						},
					},
				},
			},
		);
		const applied = await resolver.reconcile(input, world.transport);
		expect(applied.outputs.operationConfirmed).toBe(false);
		expect(world.calls[1]?.body).toMatchObject({
			tags: [`hobo-artifact:${artifactDigest}`, `hobo-owner:${owner}`],
		});
		const pinned = parseResolveRequest({
			...input,
			ref: { ...input.ref, physicalId: "17" },
		});
		const observed = await resolver.read?.(pinned, world.transport);
		expect(observed?.outputs).toMatchObject({
			artifactDigest,
			ready: true,
			operationConfirmed: true,
			region: "nyc3",
			size: "s-1vcpu-1gb",
			vcpus: 1,
			memoryMb: 1024,
			diskGb: 25,
			image: "ubuntu-24-04-x64",
			vpcUuid: "5a4981aa-9653-4bd1-bef5-d6bff52042e4",
			tags: [`hobo-artifact:${artifactDigest}`, `hobo-owner:${owner}`],
		});
		expect(
			(await resolver.read?.(request, world.transport))?.outputs,
		).not.toHaveProperty("artifactDigest");
	});
	it("does not attest the requested app artifact while an older deployment remains active", async () => {
		const artifactDigest = `sha256:${"a".repeat(64)}`,
			oldDigest = `sha256:${"c".repeat(64)}`;
		const app = digitaloceanResolvers({
			resolveCredential: async () => DIGITALOCEAN_PACT_TOKEN,
		}).find((item) => item.productId === DIGITALOCEAN_APP_SERVICE_PRODUCT_ID);
		if (!app) throw new Error("app resolver missing");
		const input = parseResolveRequest({
			ref: {
				slot: "service",
				productId: DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
				logicalId: "api",
				physicalId: "app17",
			},
			desired: { name: "api", artifactDigest },
			credentialRef: request.credentialRef,
		});
		const world = digitaloceanWorld("app17 is redeploying");
		const observed = await app.read?.(input, world.transport);
		expect(observed?.outputs.artifactDigest).toBe(oldDigest);
		expect(observed?.outputs.ready).toBe(false);
	});
	it("publishes price estimates without certifying a free tier as a zero bill", () => {
		for (const capability of createDigitalOceanProvider().capabilities)
			expect(
				capability.estimateCost({ port: capability.port }).pricingStatus,
			).toBe("estimate");
	});
	it("reads capacity and price from the provider, never below what it charges", async () => {
		expect(
			await readDropletSizes(
				reading(digitaloceanWorld("sizes are listed").transport),
			),
		).toEqual([
			{
				slug: "example-large",
				vcpus: 4,
				memoryMb: 16384,
				diskGb: 200,
				hourlyUsdMicros: 125_000,
				monthlyUsdMicros: 84_000_000,
				regions: ["ams3", "nyc3"],
				available: false,
			},
			{
				slug: "s-1vcpu-1gb",
				vcpus: 1,
				memoryMb: 1024,
				diskGb: 25,
				hourlyUsdMicros: 7_440,
				monthlyUsdMicros: 5_000_000,
				regions: ["ams3", "nyc3"],
				available: true,
			},
		]);
	});
	it.each([undefined, 0, -1, "0.1", 1e-7])(
		"quotes nothing from a size priced %s",
		async (price_hourly) => {
			const size = {
				slug: "s-1vcpu-1gb",
				vcpus: 1,
				memory: 1024,
				disk: 25,
				price_monthly: 5,
				regions: ["nyc3"],
				available: true,
				...(price_hourly === undefined ? undefined : { price_hourly }),
			};
			const priced = { ...size, slug: "s-1vcpu-2gb", price_hourly: 0.01 };
			const quoted = await readDropletSizes(
				reading(async () => json(200, { sizes: [size, priced] })),
			);
			expect(quoted.map(({ slug }) => slug)).toEqual(["s-1vcpu-2gb"]);
			await expect(
				readDropletSizes(reading(async () => json(200, { sizes: [size] }))),
			).rejects.toThrow(/no listed size/u);
		},
	);
	it("lists every server that carries a tag, across pages", async () => {
		const droplets = Array.from({ length: 201 }, (_, index) => ({
			id: index + 1,
			name: "twin",
		}));
		const queries: string[] = [];
		const listed = await readTaggedDroplets({
			...reading(async ({ url }) => {
				const { searchParams } = new URL(url);
				queries.push(String(searchParams.get("tag_name")));
				const from = (Number(searchParams.get("page")) - 1) * 200;
				return json(200, { droplets: droplets.slice(from, from + 200) });
			}),
			tag: "hobo:one",
		});
		expect(listed).toHaveLength(201);
		expect(listed.at(-1)).toEqual({ id: "201", name: "twin" });
		expect(queries).toEqual(["hobo:one", "hobo:one"]);
	});
	it("identifies the account and team a token belongs to", async () => {
		expect(
			await readDigitalOceanAccount(
				reading(digitaloceanWorld("the account is active").transport),
			),
		).toEqual({
			uuid: "b6fr89dbf6d9156cace5f3c78dc9851d957381ef",
			teamUuid: "5df3e3004a17e242b7c20ca6c9fc25b701a47ece",
			status: "active",
			dropletLimit: 25,
		});
	});
	it("reads and deletes the pinned resource even after its name changes", async () => {
		const world = digitaloceanWorld("droplet 17 was renamed");
		const calls = () =>
			world.calls.map((call) => `${call.method} ${call.path}`);
		expect((await resolver.read?.(request, world.transport))?.physicalId).toBe(
			"17",
		);
		await resolver.delete(request, world.transport);
		expect(calls()).toContain("DELETE /v2/droplets/17");
		expect(calls()).not.toContain("DELETE /v2/droplets/18");
		expect((await resolver.read?.(request, world.transport))?.physicalId).toBe(
			"17",
		);
	});
	it("does not recreate a missing pinned resource under another identity", async () => {
		const world = digitaloceanWorld("droplet 17 is gone");
		await expect(resolver.reconcile(request, world.transport)).rejects.toThrow(
			/physical|pinned/i,
		);
		expect(world.calls.map((call) => call.method)).not.toContain("POST");
	});
	it("refuses an exact-ID response that identifies another resource", async () => {
		const answersForAnotherDroplet: HttpTransport = async () =>
			json(200, { droplet: { id: 18, name: "api" } });
		await expect(
			resolver.read?.(request, answersForAnotherDroplet),
		).rejects.toThrow(/identity|physical/i);
	});
	it.each(["new", "active", "off", "archive"])(
		"requires explicit active state for readiness: %s",
		async (status) => {
			const world = digitaloceanWorld(`droplet 17 is ${status}`);
			const result = await resolver.read?.(request, world.transport);
			expect(result?.outputs.ready).toBe(status === "active");
			expect(result?.outputs.operationConfirmed).toBe(status === "active");
		},
	);
	it("does not read an undocumented droplet status as ready", async () => {
		const undocumentedStatus: HttpTransport = async () =>
			json(200, { droplet: { id: 17, name: "api", status: "unknown" } });
		const result = await resolver.read?.(request, undocumentedStatus);
		expect(result?.outputs.ready).toBe(false);
		expect(result?.outputs.operationConfirmed).toBe(false);
	});
	it("does not adopt from an exhausted list before uniqueness is proven", async () => {
		const limited = digitaloceanResolvers({
			resolveCredential: async () => DIGITALOCEAN_PACT_TOKEN,
			maxListPages: 1,
		}).find((item) => item.productId === DIGITALOCEAN_DROPLET_PRODUCT_ID);
		if (!limited) throw new Error("droplet resolver missing");
		const world = digitaloceanWorld("droplets fill the first page");
		await expect(limited.read?.(unpinned, world.transport)).rejects.toThrow(
			/pages|uniqueness/i,
		);
	});
});
