import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseResolveRequest } from "@hobo/core";
import { expect, it } from "vitest";
import {
	createKubernetesHttpsTransport,
	KUBERNETES_SERVICE_PRODUCT_ID,
	kubernetesResolverRegistry,
	parseKubeconfig,
} from "../src/index.js";

const kubeconfigPath = process.env.HOBO_KUBERNETES_LIVE_KUBECONFIG;
const namespace = process.env.HOBO_KUBERNETES_LIVE_NAMESPACE;

it.skipIf(!kubeconfigPath)(
	"creates, updates and removes its own ClusterIP Service and refuses another deployment's through the real apiserver",
	async () => {
		if (!kubeconfigPath || !namespace)
			throw new Error(
				"Set the live kubeconfig and a disposable test namespace",
			);
		const access = parseKubeconfig(await readFile(kubeconfigPath, "utf8"));
		const token = access.bearerToken;
		if (!token) throw new Error("The resolver lane requires a bearer token");
		const transport = createKubernetesHttpsTransport(access.tls);
		const resolver = kubernetesResolverRegistry({
			apiServerUrl: access.apiServerUrl,
			resolveCredential: async () => token,
		}).get(KUBERNETES_SERVICE_PRODUCT_ID);
		if (!resolver) throw new Error("Kubernetes Service resolver missing");
		const name = `hobo-live-${randomUUID()}`;
		const requestFor = (owner: string, port = 80) =>
			parseResolveRequest({
				ref: {
					slot: "api",
					productId: KUBERNETES_SERVICE_PRODUCT_ID,
					logicalId: name,
				},
				credentialRef: "secret://camp/live-test",
				desired: { namespace, spec: { ports: [{ port }] } },
				owner: `sha256:${owner.repeat(64)}`,
			});
		const request = requestFor("a");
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
				requestFor("a", 8080),
				transport,
			);
			expect(updated.action).toBe("update");
			for (const operation of ["reconcile", "read", "delete"] as const) {
				await expect(
					resolver[operation](requestFor("b"), transport),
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
	},
	45_000,
);
