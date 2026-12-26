import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	pactBackedTransport,
	runStepFailures,
	stepFailureViolations,
} from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import {
	cleanupWorkload,
	createKubernetesApiClient,
	parseWorkloadPlacement,
	provisionWorkload,
	type WorkloadPlacement,
} from "../src/index.js";

const PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-kubernetes-apiserver.pact.json",
		import.meta.url,
	),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);
const NAMESPACE = "/api/v1/namespaces/hobo-try-site";
const DEPLOYMENT =
	"/apis/apps/v1/namespaces/hobo-try-site/deployments/try-site";
const SERVICE = `${NAMESPACE}/services/try-site`;
const EVERYTHING = [NAMESPACE, SERVICE, DEPLOYMENT];

interface Marks {
	readonly [key: string]: string;
}
interface Metadata {
	readonly name: string;
	readonly namespace?: string;
	readonly labels?: Marks;
	readonly annotations?: Marks;
	readonly deletionTimestamp?: string;
}
interface ClusterObject {
	readonly kind: string;
	readonly metadata: Metadata;
	readonly spec?: JsonObject;
	readonly status?: JsonObject;
}

function placed(replicas = 2): WorkloadPlacement {
	return parseWorkloadPlacement({
		name: "try-site",
		namespace: "hobo-try-site",
		image:
			"ghcr.io/hobo/try-site@sha256:221b467378d5ca6ae498f03408d3b19d3b762bb8b078a99a014b61c33d1f1240",
		replicas,
	});
}

function stored(sent: ClusterObject, uid: number): ClusterObject {
	const extra =
		sent.kind === "Service" ? { clusterIP: "10.96.42.17" } : undefined;
	return {
		kind: sent.kind,
		metadata: {
			...sent.metadata,
			...{
				uid: `3d1a9c40-0000-4000-8000-00000000000${uid}`,
				resourceVersion: `${uid}`,
				generation: 1,
				creationTimestamp: "2026-08-08T12:00:00Z",
			},
		},
		spec: { ...sent.spec, ...extra },
		status: sent.kind === "Namespace" ? { phase: "Active" } : {},
	};
}

function cluster() {
	const objects = new Map<string, ClusterObject>();
	const contract = pactBackedTransport(PACT);
	const transport: HttpTransport = async (request) => {
		const { method, url, body } = request;
		await contract.transport(request);
		const { pathname } = new URL(url);
		const answer = (status: number, value: ClusterObject | JsonObject) => ({
			status,
			headers: {},
			body: JSON.stringify(value),
		});
		const failure = (code: number, reason: string) =>
			answer(code, { kind: "Status", status: "Failure", reason, code });
		if (method === "POST") {
			const sent: ClusterObject = JSON.parse(body ?? "{}");
			const path = `${pathname}/${sent.metadata.name}`;
			if (objects.has(path)) return failure(409, "AlreadyExists");
			const created = stored(sent, objects.size + 1);
			objects.set(path, created);
			return answer(201, created);
		}
		const found = objects.get(pathname);
		if (found === undefined) return failure(404, "NotFound");
		if (method === "DELETE") objects.delete(pathname);
		return answer(200, found);
	};
	const change = (path: string, metadata: Partial<Metadata>) => {
		const found = objects.get(path);
		if (found === undefined) throw new Error(`${path} is not in the cluster`);
		objects.set(path, {
			...found,
			metadata: { ...found.metadata, ...metadata },
		});
	};
	return {
		transport,
		contract,
		change,
		remove: (path: string) => objects.delete(path),
		inventory: () => [...objects.keys()].sort(),
	};
}

function clientOver(transport: HttpTransport) {
	return createKubernetesApiClient({
		apiServerUrl: "https://cluster.example.test:6443",
		transport: {
			request: ({ method, url, headers, body }) =>
				transport({
					method,
					url,
					headers,
					...(body === undefined ? undefined : { body }),
				}),
		},
	});
}

const place = (transport: HttpTransport, placement = placed()) =>
	provisionWorkload({ client: clientOver(transport), placement });

describe("a placement that failed part-way", () => {
	it("is finished by a retry, whichever step failed", async () => {
		const worlds: ReturnType<typeof cluster>[] = [];
		const results = await runStepFailures({
			label: "Kubernetes placement",
			world: () => {
				const world = cluster();
				worlds.push(world);
				return world;
			},
			startProcess:
				({ transport }) =>
				async () => {
					await place(transport);
				},
			expected: EVERYTHING,
		});
		expect(stepFailureViolations(results)).toEqual([]);
		for (const { contract } of worlds) {
			expect(contract.countUnmatched()).toBe(0);
			expect(contract.fidelityViolations()).toEqual([]);
		}
	});

	it("still owns the namespace it created, so cleanup removes it", async () => {
		const world = cluster();
		await place(world.transport);
		const receipt = await place(world.transport);
		expect(receipt.adopted).toBe(false);
		const outcome = await cleanupWorkload({
			client: clientOver(world.transport),
			receipt,
			now: () => 0,
		});
		expect(outcome.state).toBe("deleting");
	});
});

describe("an object HoBo did not create for this placement", () => {
	const unmarked = { annotations: {} };
	const otherManager = { labels: { "app.kubernetes.io/managed-by": "Helm" } };
	const deleting = { deletionTimestamp: "2026-08-08T12:05:00Z" };

	it.each([
		["deployment without the mark", DEPLOYMENT, unmarked],
		["deployment another tool manages", DEPLOYMENT, otherManager],
		["deployment being deleted", DEPLOYMENT, deleting],
		["service without the mark", SERVICE, unmarked],
		["service another tool manages", SERVICE, otherManager],
		["service being deleted", SERVICE, deleting],
	])("refuses a %s", async (_label, path, metadata) => {
		const world = cluster();
		await place(world.transport);
		world.change(path, metadata);
		await expect(place(world.transport)).rejects.toMatchObject({
			code: "PROVISIONING_CONFLICT",
		});
		expect(world.inventory()).toEqual(EVERYTHING);
	});

	it("refuses a deployment made for another replica count", async () => {
		const world = cluster();
		await place(world.transport);
		await expect(place(world.transport, placed(3))).rejects.toMatchObject({
			code: "PROVISIONING_CONFLICT",
		});
	});

	it.each([
		["without the mark", unmarked],
		[
			"HoBo made for another workload",
			{ annotations: { "hobo.dev/created-for": "other" } },
		],
	])("retains a namespace %s", async (_label, metadata) => {
		const world = cluster();
		await place(world.transport);
		world.change(NAMESPACE, metadata);
		world.remove(DEPLOYMENT);
		world.remove(SERVICE);
		const receipt = await place(world.transport);
		expect(receipt.adopted).toBe(true);
	});
});
