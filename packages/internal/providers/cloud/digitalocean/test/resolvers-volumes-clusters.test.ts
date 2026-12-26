import type {
	HttpTransport,
	ResolveOutcome,
	ResolveRequest,
	ResourceResolver,
} from "@hobo/core";
import { parseResolveRequest, ResolverError } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import type { PactWorld } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
	DIGITALOCEAN_FIREWALL_PRODUCT_ID,
	DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
	DIGITALOCEAN_VPC_PRODUCT_ID,
	type DigitalOceanResolverOptions,
	digitaloceanResolverRegistry,
} from "../src/index.js";
import {
	assertWorldsHonouredThePact,
	bodyOf,
	changedBy,
	createdOnce,
	DIGITALOCEAN_PACT_TOKEN,
	digitaloceanWorld,
} from "./support/pact-world.js";

afterEach(assertWorldsHonouredThePact);

type Rec = JsonObject;

const VOLUMES = "/v2/volumes";
const CLUSTERS = "/v2/kubernetes/clusters";
const TOKEN = DIGITALOCEAN_PACT_TOKEN;
const CREDENTIAL_REF = "owner://DIGITALOCEAN_TOKEN";
const VOLUME_LIST = `GET ${VOLUMES}?page=1&per_page=200`;
const CLUSTER_LIST = `GET ${CLUSTERS}?page=1&per_page=200`;
const CLUSTER_ENDPOINT =
	"https://bd5f5959-5e1e-4205-a714-a914373942af.k8s.ondigitalocean.com";

const countOf = (world: PactWorld, method: string, path: string) =>
	world.calls.filter((call) => call.method === method && call.path === path)
		.length;

const volumeCreatedOnce = () =>
	digitaloceanWorld("volumes absent", {
		lifecycle: createdOnce({
			create: `POST ${VOLUMES}`,
			list: VOLUME_LIST,
			afterCreate: "volumes absent: list volumes after the data-1 create",
		}),
	});

const clusterCreatedOnce = () =>
	digitaloceanWorld("kubernetes clusters absent", {
		lifecycle: createdOnce({
			create: `POST ${CLUSTERS}`,
			list: CLUSTER_LIST,
			afterCreate:
				"kubernetes clusters absent: list clusters after the apps-1 create",
		}),
	});

const volumeResized = () =>
	digitaloceanWorld("volumes hold data-1 at 10 GB", {
		lifecycle: changedBy({
			write: `POST ${VOLUMES}/506f78a4-e098-11e5-ad9f-000f53306ae1/actions`,
			list: VOLUME_LIST,
			afterWrite: "volumes hold data-1 at 10 GB: list volumes after the resize",
		}),
	});

function resolverFor(
	productId: string,
	overrides: Partial<DigitalOceanResolverOptions> = {},
): ResourceResolver {
	const resolver = digitaloceanResolverRegistry({
		resolveCredential: async () => TOKEN,
		nowMs: Date.parse("2026-08-19T12:00:00.000Z"),
		...overrides,
	}).get(productId);
	if (resolver === undefined) throw new Error(`no resolver for ${productId}`);
	return resolver;
}

const OWNER = `sha256:${"b".repeat(64)}`;

function request(input: {
	readonly productId: string;
	readonly logicalId: string;
	readonly desired?: Rec;
	readonly physicalId?: string;
}): ResolveRequest {
	return parseResolveRequest({
		ref: {
			slot: "data",
			productId: input.productId,
			logicalId: input.logicalId,
			...(input.physicalId === undefined
				? undefined
				: { physicalId: input.physicalId }),
		},
		desired: input.desired ?? {},
		credentialRef: CREDENTIAL_REF,
		owner: OWNER,
	});
}

async function failureOf(
	run: () => Promise<void>,
): Promise<{ code: string; message: string }> {
	try {
		await run();
	} catch (error) {
		if (!(error instanceof ResolverError)) throw error;
		return { code: error.code, message: error.message };
	}
	throw new Error("expected a refusal, but the call succeeded");
}

const volumeRequest = {
	productId: DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
	logicalId: "data-1",
	desired: { region: "nyc3", sizeGigabytes: 10 },
} as const;

const asOutcome = (outcome: ResolveOutcome | undefined): ResolveOutcome => {
	if (outcome === undefined) throw new Error("expected an outcome");
	return outcome;
};

describe("block storage volumes", () => {
	it("creates a volume that does not exist", async () => {
		const world = digitaloceanWorld("volumes absent");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(request(volumeRequest), world.transport);
		expect(outcome.action).toBe("create");
		expect(outcome.outputs.sizeGigabytes).toBe(10);
	});

	it("creates once and adopts thereafter", async () => {
		const world = volumeCreatedOnce();
		const resolver = resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID);
		const first = await resolver.reconcile(
			request(volumeRequest),
			world.transport,
		);
		const second = await resolver.reconcile(
			request(volumeRequest),
			world.transport,
		);
		expect(second.physicalId).toBe(first.physicalId);
		expect(countOf(world, "POST", VOLUMES)).toBe(1);
	});

	it("names the volume deterministically, so the lookup can find it again", async () => {
		const world = digitaloceanWorld("volumes absent");
		await resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).reconcile(
			request(volumeRequest),
			world.transport,
		);
		expect(String(bodyOf(world, 1).name)).toContain("data-1");
	});

	it("refuses to invent a size, because a volume is billed by the gigabyte", async () => {
		const world = digitaloceanWorld("volumes absent");
		const failure = await failureOf(() =>
			resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).reconcile(
				request({ ...volumeRequest, desired: { region: "nyc3" } }),
				world.transport,
			),
		);
		expect(failure.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(failure.message).toContain("sizeGigabytes");
		expect(countOf(world, "POST", VOLUMES)).toBe(0);
	});

	it("says what to set when it refuses a missing size", async () => {
		const failure = await failureOf(() =>
			resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).reconcile(
				request({ ...volumeRequest, desired: { region: "nyc3" } }),
				digitaloceanWorld("volumes absent").transport,
			),
		);
		expect(failure.message).toMatch(/for example/u);
	});

	it("refuses to invent a region, because placement is a residency decision", async () => {
		const failure = await failureOf(() =>
			resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).reconcile(
				request({ ...volumeRequest, desired: { sizeGigabytes: 10 } }),
				digitaloceanWorld("volumes absent").transport,
			),
		);
		expect(failure.message.toLowerCase()).toContain("region");
	});

	it("passes a requested filesystem type through", async () => {
		const world = digitaloceanWorld("volumes absent");
		await resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).reconcile(
			request({
				...volumeRequest,
				desired: { ...volumeRequest.desired, filesystemType: "ext4" },
			}),
			world.transport,
		);
		expect(bodyOf(world, 1).filesystem_type).toBe("ext4");
	});

	it("omits the filesystem type when none was asked for", async () => {
		const world = digitaloceanWorld("volumes absent");
		await resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).reconcile(
			request(volumeRequest),
			world.transport,
		);
		expect(bodyOf(world, 1)).not.toHaveProperty("filesystem_type");
	});

	it("reports the volume's observed shape", async () => {
		const world = digitaloceanWorld("volumes hold data-1 formatted ext4");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(request(volumeRequest), world.transport);
		expect(outcome.outputs).toMatchObject({
			name: "data-1",
			sizeGigabytes: 10,
			region: "nyc3",
			filesystemType: "ext4",
		});
	});

	it("grows a volume that is smaller than the request", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 10 GB");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({
				...volumeRequest,
				desired: { region: "nyc3", sizeGigabytes: 50 },
			}),
			world.transport,
		);
		expect(outcome.action).toBe("update");
		expect(bodyOf(world, 1).type).toBe("resize");
		expect(bodyOf(world, 1).size_gigabytes).toBe(50);
	});

	it("says a resize is accepted, not applied", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 10 GB");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({
				...volumeRequest,
				desired: { region: "nyc3", sizeGigabytes: 50 },
			}),
			world.transport,
		);
		expect(outcome.diagnostics.join(" ")).toMatch(/accepted/u);
	});

	it("warns that the guest filesystem still needs extending", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 10 GB");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({
				...volumeRequest,
				desired: { region: "nyc3", sizeGigabytes: 50 },
			}),
			world.transport,
		);
		expect(outcome.diagnostics.join(" ")).toContain("filesystem");
	});

	it("reports the grown size after a resize", async () => {
		const world = volumeResized();
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({
				...volumeRequest,
				desired: { region: "nyc3", sizeGigabytes: 50 },
			}),
			world.transport,
		);
		expect(outcome.outputs.sizeGigabytes).toBe(50);
	});

	it("reports a shrink rather than replacing the volume", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 100 GB");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({
				...volumeRequest,
				desired: { region: "nyc3", sizeGigabytes: 10 },
			}),
			world.transport,
		);
		expect(outcome.action).not.toBe("update");
		expect(outcome.diagnostics.join(" ")).toContain("only grow");
		expect(world.calls.filter((c) => c.path.endsWith("/actions"))).toHaveLength(
			0,
		);
	});

	it("names both sizes when it reports a shrink", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 100 GB");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({
				...volumeRequest,
				desired: { region: "nyc3", sizeGigabytes: 10 },
			}),
			world.transport,
		);
		expect(outcome.diagnostics.join(" ")).toMatch(/100 GB.*10 GB/u);
	});

	it("does nothing when the size already matches", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 10 GB");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(request(volumeRequest), world.transport);
		expect(outcome.diagnostics).toEqual([]);
		expect(world.calls.filter((c) => c.method === "POST")).toHaveLength(0);
	});

	it("adopts a volume when the request names no size at all", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 10 GB");
		const outcome = await resolverFor(
			DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID,
		).reconcile(
			request({ ...volumeRequest, desired: { region: "nyc3" } }),
			world.transport,
		);
		expect(outcome.outputs.sizeGigabytes).toBe(10);
	});

	it("reads an existing volume without creating one", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 10 GB");
		const outcome = asOutcome(
			await resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).read(
				request(volumeRequest),
				world.transport,
			),
		);
		expect(outcome.outputs.name).toBe("data-1");
		expect(countOf(world, "POST", VOLUMES)).toBe(0);
	});

	it("reads nothing for a volume that does not exist", async () => {
		expect(
			await resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).read(
				request(volumeRequest),
				digitaloceanWorld("volumes absent").transport,
			),
		).toBeUndefined();
	});

	it("deletes the volume it created", async () => {
		const world = digitaloceanWorld("volumes hold data-1 at 10 GB");
		await resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).delete?.(
			request(volumeRequest),
			world.transport,
		);
		expect(world.calls.some((c) => c.method === "DELETE")).toBe(true);
	});

	it("treats an already-absent volume as deleted", async () => {
		const world = digitaloceanWorld("volumes absent");
		await expect(
			resolverFor(DIGITALOCEAN_BLOCK_STORAGE_PRODUCT_ID).delete?.(
				request(volumeRequest),
				world.transport,
			),
		).resolves.toBeUndefined();
		expect(world.calls.some((c) => c.method === "DELETE")).toBe(false);
	});
});

const clusterRequest = {
	productId: DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
	logicalId: "apps-1",
	desired: { region: "nyc3", version: "1.31.1-do.0", size: "s-2vcpu-4gb" },
} as const;

describe("DOKS clusters", () => {
	it("creates a cluster that does not exist", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(request(clusterRequest), world.transport);
		expect(outcome.action).toBe("create");
	});

	it("creates once and adopts thereafter", async () => {
		const world = clusterCreatedOnce();
		const resolver = resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID);
		const first = await resolver.reconcile(
			request(clusterRequest),
			world.transport,
		);
		const second = await resolver.reconcile(
			request(clusterRequest),
			world.transport,
		);
		expect(second.physicalId).toBe(first.physicalId);
		expect(countOf(world, "POST", CLUSTERS)).toBe(1);
	});

	it("creates exactly one node pool, named after the cluster", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
			request(clusterRequest),
			world.transport,
		);
		const pools = bodyOf(world, 1).node_pools as Rec[];
		expect(pools).toHaveLength(1);
		expect(String(pools[0]?.name)).toContain("apps-1");
	});

	it("defaults the node count to one rather than to a fleet", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
			request(clusterRequest),
			world.transport,
		);
		expect((bodyOf(world, 1).node_pools as Rec[])[0]?.count).toBe(1);
	});

	it("uses a requested node count", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
			request({
				...clusterRequest,
				desired: { ...clusterRequest.desired, nodeCount: 3 },
			}),
			world.transport,
		);
		expect((bodyOf(world, 1).node_pools as Rec[])[0]?.count).toBe(3);
	});

	it("enables autoscaling only when asked", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
			request(clusterRequest),
			world.transport,
		);
		expect((bodyOf(world, 1).node_pools as Rec[])[0]).not.toHaveProperty(
			"auto_scale",
		);
	});

	it("passes an explicit autoscale flag through, including false", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
			request({
				...clusterRequest,
				desired: { ...clusterRequest.desired, autoScale: false },
			}),
			world.transport,
		);
		expect((bodyOf(world, 1).node_pools as Rec[])[0]?.auto_scale).toBe(false);
	});

	it("uses a requested Kubernetes version and node size", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
			request({
				...clusterRequest,
				desired: {
					region: "nyc3",
					version: "1.30.0-do.0",
					size: "s-4vcpu-8gb",
				},
			}),
			world.transport,
		);
		expect(bodyOf(world, 1).version).toBe("1.30.0-do.0");
		expect((bodyOf(world, 1).node_pools as Rec[])[0]?.size).toBe("s-4vcpu-8gb");
	});

	it("refuses to invent a region", async () => {
		const failure = await failureOf(() =>
			resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
				request({ ...clusterRequest, desired: {} }),
				digitaloceanWorld("kubernetes clusters absent").transport,
			),
		);
		expect(failure.message.toLowerCase()).toContain("region");
	});

	it("refuses to invent a Kubernetes version", async () => {
		const failure = await failureOf(() =>
			resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
				request({ ...clusterRequest, desired: { region: "nyc3" } }),
				digitaloceanWorld("kubernetes clusters absent").transport,
			),
		);
		expect(failure.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(failure.message).toContain("desired.version");
	});

	it("refuses to invent a node size", async () => {
		const failure = await failureOf(() =>
			resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
				request({
					...clusterRequest,
					desired: { region: "nyc3", version: "1.31.1-do.0" },
				}),
				digitaloceanWorld("kubernetes clusters absent").transport,
			),
		);
		expect(failure.message).toContain("desired.size");
	});

	it("names an example when it refuses, so the refusal is actionable", async () => {
		const failure = await failureOf(() =>
			resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).reconcile(
				request({ ...clusterRequest, desired: { region: "nyc3" } }),
				digitaloceanWorld("kubernetes clusters absent").transport,
			),
		);
		expect(failure.message).toMatch(/for example/u);
	});

	it("says a fresh cluster is accepted, not confirmed", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(request(clusterRequest), world.transport);
		expect(outcome.diagnostics.join(" ")).toContain("provisioning");
	});

	it("says nothing about state once the cluster is running", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(request(clusterRequest), world.transport);
		expect(outcome.diagnostics).toEqual([]);
	});

	it("reports the apiserver endpoint, which is the handoff to the workload resolver", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(request(clusterRequest), world.transport);
		expect(outcome.outputs.endpoint).toBe(CLUSTER_ENDPOINT);
	});

	it("reports the cluster's observed shape", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(request(clusterRequest), world.transport);
		expect(outcome.outputs).toMatchObject({
			name: "apps-1",
			region: "nyc3",
			version: "1.31.1-do.0",
			status: "running",
		});
	});

	it("reports a version drift rather than upgrading every node", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(
			request({
				...clusterRequest,
				desired: { ...clusterRequest.desired, version: "1.32.0-do.0" },
			}),
			world.transport,
		);
		expect(outcome.diagnostics.join(" ")).toContain("restarts every node");
		expect(countOf(world, "POST", CLUSTERS)).toBe(0);
	});

	it("names both versions when it reports the drift", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(
			request({
				...clusterRequest,
				desired: { ...clusterRequest.desired, version: "1.32.0-do.0" },
			}),
			world.transport,
		);
		expect(outcome.diagnostics.join(" ")).toMatch(/1\.31\.1-do\.0.*1\.32/u);
	});

	it("reports a region drift rather than replacing the cluster", async () => {
		// A cluster's region is immutable; "converging" it means destroying one
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 in sfo3");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(request(clusterRequest), world.transport);
		expect(outcome.diagnostics.join(" ")).toContain("immutable");
	});

	it("reports both drifts at once rather than stopping at the first", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 in sfo3");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(
			request({
				...clusterRequest,
				desired: { ...clusterRequest.desired, version: "1.32.0-do.0" },
			}),
			world.transport,
		);
		expect(outcome.diagnostics.length).toBeGreaterThan(1);
	});

	it("stays quiet when the request names no version or region to compare", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(
			request({ ...clusterRequest, desired: { region: "nyc3" } }),
			world.transport,
		);
		expect(outcome.diagnostics).toEqual([]);
	});

	it("carries both the state and the drift when a provisioning cluster also drifts", async () => {
		const world = digitaloceanWorld(
			"kubernetes clusters hold apps-1 provisioning",
		);
		const outcome = await resolverFor(
			DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID,
		).reconcile(
			request({
				...clusterRequest,
				desired: { ...clusterRequest.desired, version: "1.32.0-do.0" },
			}),
			world.transport,
		);
		const joined = outcome.diagnostics.join(" ");
		expect(joined).toContain("provisioning");
		expect(joined).toContain("restarts every node");
	});

	it("reads an existing cluster without creating one", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		const outcome = asOutcome(
			await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).read(
				request(clusterRequest),
				world.transport,
			),
		);
		expect(outcome.outputs.name).toBe("apps-1");
		expect(countOf(world, "POST", CLUSTERS)).toBe(0);
	});

	it("reads nothing for a cluster that does not exist", async () => {
		expect(
			await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).read(
				request(clusterRequest),
				digitaloceanWorld("kubernetes clusters absent").transport,
			),
		).toBeUndefined();
	});

	it("deletes the cluster it created", async () => {
		const world = digitaloceanWorld("kubernetes clusters hold apps-1 running");
		await resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).delete?.(
			request(clusterRequest),
			world.transport,
		);
		expect(world.calls.some((c) => c.method === "DELETE")).toBe(true);
	});

	it("treats an already-absent cluster as deleted", async () => {
		const world = digitaloceanWorld("kubernetes clusters absent");
		await expect(
			resolverFor(DIGITALOCEAN_KUBERNETES_CLUSTER_PRODUCT_ID).delete?.(
				request(clusterRequest),
				world.transport,
			),
		).resolves.toBeUndefined();
		expect(world.calls.some((c) => c.method === "DELETE")).toBe(false);
	});
});

const networkRequest = {
	productId: DIGITALOCEAN_VPC_PRODUCT_ID,
	logicalId: "net-1",
	desired: { region: "nyc3", ipRange: "10.10.10.0/24" },
} as const;

const firewallRequest = {
	productId: DIGITALOCEAN_FIREWALL_PRODUCT_ID,
	logicalId: "fw-1",
	desired: {
		targetTag: "hobo-server:api",
		outbound: [
			{ protocol: "tcp", ports: "443", addresses: ["0.0.0.0/0", "::/0"] },
		],
	},
} as const;

const sent = (world: PactWorld) =>
	world.calls.map((call) => `${call.method} ${call.path.split("?")[0]}`);

describe("the private network and firewall around a server", () => {
	const FIREWALL_ID = "bb4b2611-3d72-467b-8602-280330ecd65c";

	it.each([
		{
			noun: "vpcs",
			name: "net-1",
			input: networkRequest,
			list: "GET /v2/vpcs?page=1&per_page=200",
			afterCreate: "vpcs absent: list vpcs after the net-1 create",
			recorded: {},
			action: "adopt",
		},
		{
			noun: "firewalls",
			name: "fw-1",
			input: firewallRequest,
			list: `GET /v2/firewalls/${FIREWALL_ID}`,
			afterCreate: "firewalls absent: read fw-1 after its create",
			recorded: { physicalId: FIREWALL_ID },
			action: "noop",
		},
	])(
		"creates one of the $noun and finds it afterwards",
		async ({ noun, name, input, list, afterCreate, recorded, action }) => {
			const world = digitaloceanWorld(`${noun} absent`, {
				lifecycle: createdOnce({
					create: `POST /v2/${noun}`,
					list,
					afterCreate,
				}),
			});
			const resolver = resolverFor(input.productId);
			const first = await resolver.reconcile(request(input), world.transport);
			const second = await resolver.reconcile(
				request({ ...input, ...recorded }),
				world.transport,
			);
			expect(first.outputs.operationConfirmed).toBe(false);
			expect(second).toMatchObject({
				action,
				physicalId: first.physicalId,
				diagnostics: [],
				outputs: { name, ready: true, operationConfirmed: true },
			});
			expect(countOf(world, "POST", `/v2/${noun}`)).toBe(1);
		},
	);

	it("has the tag in place before a firewall that allows nothing in", async () => {
		const world = digitaloceanWorld("firewalls absent");
		await resolverFor(DIGITALOCEAN_FIREWALL_PRODUCT_ID).reconcile(
			request(firewallRequest),
			world.transport,
		);
		expect(sent(world)).toEqual([
			"GET /v2/firewalls",
			"GET /v2/tags/hobo-server%3Aapi",
			"POST /v2/tags",
			"POST /v2/firewalls",
		]);
		expect(bodyOf(world, 3)).toMatchObject({
			inbound_rules: [],
			tags: ["hobo-server:api"],
		});
	});

	it("does not create a tag that already exists", async () => {
		const world = digitaloceanWorld("firewalls absent, server tag present");
		await resolverFor(DIGITALOCEAN_FIREWALL_PRODUCT_ID).reconcile(
			request(firewallRequest),
			world.transport,
		);
		expect(sent(world)).not.toContain("POST /v2/tags");
	});

	it("does not call a firewall ready when it was opened or lost its tag", async () => {
		const world = digitaloceanWorld(
			"firewalls hold fw-1 opened to ssh and off the server tag",
		);
		const outcome = await resolverFor(
			DIGITALOCEAN_FIREWALL_PRODUCT_ID,
		).reconcile(
			request({ ...firewallRequest, physicalId: FIREWALL_ID }),
			world.transport,
		);
		expect(outcome.outputs.ready).toBe(false);
		expect(outcome.diagnostics).toEqual([
			expect.stringContaining("inbound rules differ"),
			expect.stringContaining("does not cover the tag hobo-server:api"),
		]);
		expect(world.calls.map(({ method }) => method)).not.toContain("POST");
	});

	it.each([
		["no outbound rule", { targetTag: "hobo-server:api" }],
		[
			"an unreadable inbound rule",
			{ ...firewallRequest.desired, inbound: [{ protocol: "tcp" }] },
		],
		[
			"a rule that denies traffic",
			{
				...firewallRequest.desired,
				inbound: [
					{
						protocol: "tcp",
						ports: "22",
						addresses: ["0.0.0.0/0"],
						action: "deny",
					},
				],
			},
		],
		[
			"a port on icmp",
			{
				...firewallRequest.desired,
				outbound: [{ protocol: "icmp", ports: "8", addresses: ["0.0.0.0/0"] }],
			},
		],
		["no usable tag", { ...firewallRequest.desired, targetTag: "a b" }],
	])("sends nothing for a firewall with %s", async (_label, desired) => {
		const calls: string[] = [];
		const failure = await failureOf(async () => {
			await resolverFor(DIGITALOCEAN_FIREWALL_PRODUCT_ID).reconcile(
				request({ ...firewallRequest, desired }),
				async (call) => {
					calls.push(call.url);
					return { status: 500, headers: {}, body: "" };
				},
			);
		});
		expect(failure.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(calls).toEqual([]);
	});

	it("reports unreadable firewall rules and still deletes the firewall", async () => {
		const deleted: string[] = [];
		const transport: HttpTransport = async ({ method, url }) => {
			if (method === "DELETE") {
				deleted.push(new URL(url).pathname);
				return { status: 204, headers: {}, body: "" };
			}
			const firewall = { id: "fw", name: "fw-1", status: "succeeded" };
			return {
				status: 200,
				headers: {},
				body: JSON.stringify({ firewall, firewalls: [firewall] }),
			};
		};
		const resolver = resolverFor(DIGITALOCEAN_FIREWALL_PRODUCT_ID);
		const known = request({ ...firewallRequest, physicalId: "fw" });
		const observed = await resolver.read(known, transport);
		expect(observed?.outputs.ready).toBe(false);
		expect(observed?.diagnostics.join(" ")).toContain("cannot be read");
		await resolver.delete(known, transport);
		expect(deleted).toEqual(["/v2/firewalls/fw"]);
	});

	it("reports a network in another region, and that it is the region default", async () => {
		const world = digitaloceanWorld("vpcs hold net-1 as the default of sfo3");
		const outcome = await resolverFor(DIGITALOCEAN_VPC_PRODUCT_ID).reconcile(
			request(networkRequest),
			world.transport,
		);
		expect(outcome.outputs).toMatchObject({
			ready: false,
			regionDefault: true,
		});
		expect(outcome.diagnostics.join(" ")).toContain("region sfo3");
		expect(sent(world)).toEqual(["GET /v2/vpcs"]);
	});
});
