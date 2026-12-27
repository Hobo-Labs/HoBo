import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseResolveRequest } from "@hobo/core";
import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import { isJsonArray } from "@hobo/core/json-value";
import { describe, expect, it } from "vitest";
import {
	createKubernetesHttpsTransport,
	KUBERNETES_DEPLOYMENT_PRODUCT_ID,
	KUBERNETES_SERVICE_PRODUCT_ID,
	kubernetesResolverRegistry,
	parseKubeconfig,
} from "../src/index.js";

const kubeconfigPath = process.env.HOBO_KUBERNETES_LIVE_KUBECONFIG;
const namespace = process.env.HOBO_KUBERNETES_LIVE_NAMESPACE;
const WEB_IMAGE =
	"docker.io/library/busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";

async function connect(productId: string) {
	if (!kubeconfigPath || !namespace)
		throw new Error("Set the live kubeconfig and a disposable test namespace");
	const access = parseKubeconfig(await readFile(kubeconfigPath, "utf8"));
	const token = access.bearerToken;
	if (!token) throw new Error("The resolver lane requires a bearer token");
	const transport = createKubernetesHttpsTransport(access.tls);
	const resolver = kubernetesResolverRegistry({
		apiServerUrl: access.apiServerUrl,
		resolveCredential: async () => token,
	}).get(productId);
	if (!resolver) throw new Error(`${productId} resolver missing`);
	const name = `hobo-live-${randomUUID()}`;
	return {
		name,
		namespace,
		resolver,
		transport,
		requestFor: (owner: string, spec: JsonObject) =>
			parseResolveRequest({
				ref: { slot: "api", productId, logicalId: name },
				credentialRef: "secret://camp/live-test",
				desired: { namespace, spec },
				owner: `sha256:${owner.repeat(64)}`,
			}),
		async podCount() {
			const { status, body } = await transport({
				method: "GET",
				url: `${access.apiServerUrl}/api/v1/namespaces/${namespace}/pods?labelSelector=app%3D${name}`,
				headers: { authorization: `Bearer ${token}` },
				timeoutMs: 10_000,
				maxResponseBytes: 1_000_000,
			});
			const { items } = parseJsonObject(body);
			if (status !== 200 || !isJsonArray(items))
				throw new Error(`The apiserver answered ${status} to the Pod list`);
			return items.length;
		},
	};
}

function webServer(name: string, page: string, probedPage = page): JsonObject {
	return {
		replicas: 2,
		selector: { matchLabels: { app: name } },
		template: {
			metadata: { labels: { app: name } },
			spec: {
				terminationGracePeriodSeconds: 0,
				containers: [
					{
						name: "web",
						image: WEB_IMAGE,
						command: [
							"sh",
							"-c",
							`mkdir /www && touch /www/${page} && exec httpd -f -p 8080 -h /www`,
						],
						readinessProbe: {
							httpGet: { path: `/${probedPage}`, port: 8080 },
							periodSeconds: 1,
						},
					},
				],
			},
		},
	};
}

describe.skipIf(!kubeconfigPath)("a real Kubernetes cluster", () => {
	it("creates, updates and removes its own ClusterIP Service and refuses another deployment's", async () => {
		const { name, namespace, resolver, transport, requestFor } = await connect(
			KUBERNETES_SERVICE_PRODUCT_ID,
		);
		const request = requestFor("a", { ports: [{ port: 80 }] });
		expect(await resolver.read(request, transport)).toBeUndefined();
		try {
			const created = await resolver.reconcile(request, transport);
			expect(created.action).toBe("create");
			expect(created.physicalId).toBe(`${namespace}/${name}`);
			expect(await resolver.read(request, transport)).toMatchObject({
				physicalId: created.physicalId,
				outputs: { clusterDns: `${name}.${namespace}.svc.cluster.local` },
			});
			const updated = await resolver.reconcile(
				requestFor("a", { ports: [{ port: 8080 }] }),
				transport,
			);
			expect(updated.action).toBe("update");
			for (const operation of ["reconcile", "read", "delete"] as const) {
				await expect(
					resolver[operation](
						requestFor("b", { ports: [{ port: 80 }] }),
						transport,
					),
				).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
			}
			expect(await resolver.read(request, transport)).toBeDefined();
		} finally {
			await resolver.delete(request, transport);
			await expect
				.poll(() => resolver.read(request, transport), {
					timeout: 15_000,
				})
				.toBeUndefined();
		}
	}, 45_000);

	it("rolls out a serving Deployment, replaces its Pods, reports a stuck rollout and removes every Pod", async () => {
		const { name, resolver, transport, requestFor, podCount } = await connect(
			KUBERNETES_DEPLOYMENT_PRODUCT_ID,
		);
		const request = requestFor("a", webServer(name, "first"));
		const rollout = async () =>
			(await resolver.read(request, transport))?.outputs;
		expect(await rollout()).toBeUndefined();
		try {
			const created = await resolver.reconcile(request, transport);
			expect(created).toMatchObject({
				action: "create",
				outputs: { ready: false, lifecycleStatus: "pending" },
			});
			await expect.poll(rollout, { timeout: 60_000 }).toMatchObject({
				ready: true,
				lifecycleStatus: "ready",
				generation: 1,
				updatedReplicas: 2,
				availableReplicas: 2,
				artifactDigest: WEB_IMAGE.split("@")[1],
			});

			const updated = await resolver.reconcile(
				requestFor("a", webServer(name, "second")),
				transport,
			);
			expect(updated).toMatchObject({
				action: "update",
				outputs: { ready: false, generation: 2 },
			});
			await expect.poll(rollout, { timeout: 60_000 }).toMatchObject({
				ready: true,
				observedGeneration: 2,
				updatedReplicas: 2,
				availableReplicas: 2,
			});

			await expect(
				resolver.delete(requestFor("b", webServer(name, "second")), transport),
			).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });

			await resolver.reconcile(
				requestFor("a", {
					...webServer(name, "third", "missing"),
					progressDeadlineSeconds: 2,
				}),
				transport,
			);
			await expect.poll(rollout, { timeout: 30_000 }).toMatchObject({
				ready: false,
				lifecycleStatus: "failed",
				observedGeneration: 3,
			});
			expect(await podCount()).toBeGreaterThan(0);
		} finally {
			await resolver.delete(request, transport);
			await expect.poll(rollout, { timeout: 15_000 }).toBeUndefined();
			await expect.poll(podCount, { timeout: 60_000 }).toBe(0);
		}
	}, 240_000);
});
