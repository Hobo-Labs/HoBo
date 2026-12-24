import path from "node:path";
import { fileURLToPath } from "node:url";
import { must } from "@hobo/core/total-access";
import {
	createMockProviderFromPact,
	loadPactDirectory,
	type ProviderStub,
	verifyPact,
} from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";
import {
	createKubectlKubernetesClient,
	createOciRuntimeHost,
	OciPrivateComponentUnsupportedError,
} from "../../src/index.js";

const contractsDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

describe("runtime-oci-host provider verification", () => {
	it("real host satisfies composition-root pact via kubectl pact mock", async () => {
		const pacts = await loadPactDirectory(path.join(contractsDir, "pacts"));
		const hostPact = pacts.find((p) => p.provider.name === "RuntimeOciHost");
		const clusterPact = pacts.find(
			(p) => p.provider.name === "KubernetesClusterApi",
		);
		expect(hostPact).toBeDefined();
		expect(clusterPact).toBeDefined();

		const clusterMock = createMockProviderFromPact(must(clusterPact));
		const k8s = createKubectlKubernetesClient({
			namespace: "hobo-dev",
			transport: clusterMock,
		});
		const host = createOciRuntimeHost({
			kubernetes: k8s,
			namespace: "hobo-dev",
		});

		const provider: ProviderStub = {
			name: "RuntimeOciHost",
			async handle(request) {
				if (request.path === "/runtime-host/ensure") {
					const body = (request.body ?? {}) as { hoboHome?: string };
					const result = await host.ensure({
						hoboHome: body.hoboHome ?? "/tmp/hobo-home",
					});
					return {
						status: 200,
						body: {
							kind: result.kind,
							ready: result.ready,
							mode: result.details?.mode,
							isolateBoundary: "kubernetes_oci",
						},
					};
				}
				if (request.path === "/runtime-host/serve-private") {
					const body = request.body as {
						resourceName: string;
						image?: string;
						hasWasmPath?: boolean;
					};
					const { resourceName, image } = body;
					try {
						const serve = await createOciRuntimeHost({
							kubernetes: k8s,
							namespace: "hobo-dev",
							containerDependencies:
								image === undefined ? [] : [{ resourceName, image }],
						}).servePrivate({
							hoboHome: "/tmp/hobo-home",
							projectDir: "/tmp/hobo-home",
							privateComponents: body.hasWasmPath
								? [
										{
											resourceName,
											projectDir: "/tmp/hobo-home",
											wasmPath: "/tmp/hobo-home/guest.wasm",
										},
									]
								: [],
						});
						await serve.close();
						return {
							status: 200,
							body: {
								kind: serve.kind,
								isolateBoundary: serve.isolation.isolateBoundary,
								privateSandboxes: serve.isolation.privateSandboxes,
								client: serve.isolation.details?.client,
							},
						};
					} catch (error) {
						if (!(error instanceof OciPrivateComponentUnsupportedError))
							throw error;
						return { status: 422, body: { code: error.code } };
					}
				}
				return { status: 404, body: { error: "unknown path" } };
			},
		};

		const report = await verifyPact(must(hostPact), provider);
		expect(report.ok, JSON.stringify(report.failures)).toBe(true);
	});
});
