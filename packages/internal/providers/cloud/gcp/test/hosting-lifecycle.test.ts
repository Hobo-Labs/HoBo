import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type HttpTransport, parseResolveRequest } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	GCP_CLOUD_RUN_JOB_PRODUCT_ID,
	GCP_CLOUD_RUN_PRODUCT_ID,
	gcpResolverRegistry,
} from "../src/index.js";

const scope = "projects/hosting-test/locations/us-central1";
const operation = `${scope}/operations/op`;
const image = `us-docker.pkg.dev/hosting-test/images/app@sha256:${"a".repeat(64)}`;
const owner = `sha256:${"b".repeat(64)}`;
const artifact = `sha256:${"c".repeat(64)}`;

const PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-gcp-cloud-run-hosting.pact.json",
		import.meta.url,
	),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function cloudRun(): PactWorld {
	const world = pactBackedTransport(PACT);
	worlds.push(world);
	return world;
}

function serviceName(name: string): string {
	return `${scope}/services/${name}`;
}

function request(name = "app", physicalId?: string) {
	const ref = {
		slot: "service",
		productId: GCP_CLOUD_RUN_PRODUCT_ID,
		logicalId: "app",
	};
	return parseResolveRequest({
		ref: physicalId === undefined ? ref : { ...ref, physicalId },
		desired: {
			name,
			location: "us-central1",
			image,
			serviceAccount: "hosting@hosting-test.iam.gserviceaccount.com",
			cpu: "1",
			memory: "512Mi",
			minInstances: 1,
			maxInstances: 2,
			concurrency: 10,
			artifactDigest: artifact,
		},
		credentialRef: "secret://hosting/google",
		owner,
	});
}
function resolver() {
	const value = gcpResolverRegistry({
		projectId: "hosting-test",
		resolveCredential: async () => "token",
		operationPoll: { attempts: 1 },
	}).get(GCP_CLOUD_RUN_PRODUCT_ID);
	if (!value) throw new Error("missing Cloud Run resolver");
	return value;
}
function response(body: JsonObject, status = 200) {
	return { status, headers: {}, body: JSON.stringify(body) };
}
const ready = {
	annotations: { "hobo.dev/owner": owner, "hobo.dev/artifact": artifact },
	name: serviceName("app"),
	uri: "https://app-abc.a.run.app",
	generation: "2",
	observedGeneration: "2",
	reconciling: false,
	terminalCondition: { type: "Ready", state: "CONDITION_SUCCEEDED" },
	template: {
		serviceAccount: "hosting@hosting-test.iam.gserviceaccount.com",
		containers: [
			{ image, resources: { limits: { cpu: "1", memory: "512Mi" } } },
		],
		scaling: { minInstanceCount: 1, maxInstanceCount: 2 },
		maxInstanceRequestConcurrency: 10,
	},
};
function answeringRead(world: PactWorld, observed: JsonObject): HttpTransport {
	return async (call) =>
		call.method === "GET" ? response(observed) : world.transport(call);
}

describe("Cloud Run authoritative hosting lifecycle", () => {
	it.each([
		{ productId: GCP_CLOUD_RUN_PRODUCT_ID, budgeted: false },
		{ productId: GCP_CLOUD_RUN_PRODUCT_ID, budgeted: true },
		{ productId: GCP_CLOUD_RUN_JOB_PRODUCT_ID, budgeted: false },
		{ productId: GCP_CLOUD_RUN_JOB_PRODUCT_ID, budgeted: true },
	])(
		"$productId rejects desired.ownershipRef before resolving credentials (budgeted: $budgeted)",
		async ({ productId, budgeted }) => {
			const settings = {
				serviceAccount: "hosting@hosting-test.iam.gserviceaccount.com",
				cpu: "1",
				memory: "512Mi",
				artifactDigest: artifact,
				...(productId === GCP_CLOUD_RUN_PRODUCT_ID
					? { minInstances: 1, maxInstances: 2, concurrency: 10 }
					: {
							tasks: 1,
							parallelism: 1,
							maxRetries: 0,
							taskTimeoutSeconds: 60,
						}),
			};
			const input = parseResolveRequest({
				ref: { slot: "service", productId, logicalId: "app" },
				desired: {
					location: "us-central1",
					image,
					...(budgeted && settings),
					ownershipRef: owner,
				},
				credentialRef: "secret://hosting/google",
				owner,
			});
			const run = gcpResolverRegistry({
				projectId: "hosting-test",
				resolveCredential: async () => {
					throw new Error("unexpected credential lookup");
				},
			}).get(productId);
			if (!run) throw new Error("missing Cloud Run resolver");
			const world = cloudRun();
			for (const operation of ["read", "reconcile", "delete"] as const)
				await expect(
					run[operation]?.(input, world.transport),
				).rejects.toMatchObject({
					code: "RESOLVER_PRODUCT_UNSUPPORTED",
					message: expect.stringContaining("desired.ownershipRef"),
				});
			expect(world.calls).toHaveLength(0);
		},
	);
	it("reports the independently read native serving URI without inventing a URL", async () => {
		expect(
			(await resolver().read?.(request("app-native"), cloudRun().transport))
				?.outputs.servingEndpoint,
		).toBe("https://native-other.a.run.app/");
		expect(
			(await resolver().read?.(request("app-lagging"), cloudRun().transport))
				?.outputs.servingEndpoint,
		).toBeUndefined();
		for (const uri of [
			"https://user:credential@native-other.a.run.app",
			"https://unverified.example.test",
		])
			expect(
				(
					await resolver().read?.(
						request(),
						answeringRead(cloudRun(), { ...ready, uri }),
					)
				)?.outputs.servingEndpoint,
			).toBeUndefined();
	});
	it("rejects extra sidecars outside the approved capacity and artifact shape", async () => {
		expect(
			(await resolver().read?.(request("app-sidecar"), cloudRun().transport))
				?.outputs.ready,
		).toBe(false);
	});
	it("uses the observed image content digest rather than a caller supplied annotation", async () => {
		const result = await resolver().read?.(request(), cloudRun().transport);
		expect(result?.outputs).toMatchObject({
			artifactDigest: `sha256:${"a".repeat(64)}`,
			artifactMarker: artifact,
		});
		const missing = await resolver().read?.(
			request("app-tagged"),
			cloudRun().transport,
		);
		expect(missing?.outputs.artifactDigest).toBeUndefined();
		expect(missing?.outputs.ready).toBe(false);
	});
	it("requires a current successful terminal condition, not merely an endpoint", async () => {
		for (const [name, expected] of [
			["app", true],
			["app-reconciling", false],
			["app-lagging", false],
			["app-pending", false],
		] as const) {
			const result = await resolver().read?.(
				request(name),
				cloudRun().transport,
			);
			expect(result?.outputs.ready).toBe(expected);
		}
	});
	it("rejects foreign resource identity and a foreign previously bound physical id", async () => {
		await expect(
			resolver().read?.(
				request(),
				answeringRead(cloudRun(), {
					...ready,
					name: ready.name.replace("hosting-test", "another-project"),
				}),
			),
		).rejects.toThrow(/identity|scope/);
		const world = cloudRun();
		await expect(
			resolver().read?.(
				request(
					"app",
					serviceName("app").replace("hosting-test", "another-project"),
				),
				world.transport,
			),
		).rejects.toThrow(/identity|scope/);
		expect(world.calls).toHaveLength(0);
	});
	it("does not confirm creation from a completed operation whose resource is absent", async () => {
		const world = cloudRun();
		const result = await resolver().reconcile(
			request("app-vanished"),
			world.transport,
		);
		expect(world.calls.map((call) => call.method)).toEqual([
			"GET",
			"POST",
			"GET",
		]);
		expect(result.outputs.operationConfirmed).toBe(false);
		expect(result.outputs.ready).toBe(false);
	});
	it("does not report retirement while a resource remains after terminal deletion", async () => {
		await expect(
			resolver().delete(
				request("app-lingering", serviceName("app-lingering")),
				cloudRun().transport,
			),
		).rejects.toThrow(/still exists|absence/);
	});
	it("rejects a long-running operation in a different project", async () => {
		const world = cloudRun();
		await expect(
			resolver().reconcile(request("app-foreign-operation"), async (call) =>
				call.method === "POST"
					? response({
							name: operation.replace("hosting-test", "another-project"),
							done: true,
						})
					: world.transport(call),
			),
		).rejects.toThrow(/scope|project/);
	});
	it("never accepts a foreign deletion operation as retirement evidence", async () => {
		const world = cloudRun();
		await expect(
			resolver().delete(request("app", serviceName("app")), async (call) =>
				call.method === "DELETE"
					? response({
							name: operation.replace("hosting-test", "another-project"),
							done: true,
						})
					: world.transport(call),
			),
		).rejects.toThrow(/scope|project/);
		expect(world.calls.map((call) => call.method)).toEqual(["GET"]);
	});
	it("refuses to overwrite or retire a differently owned resource", async () => {
		for (const action of ["reconcile", "delete"] as const) {
			const world = cloudRun();
			await expect(
				resolver()[action](request("app-owned-elsewhere"), world.transport),
			).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
			expect(world.calls.filter((call) => call.method !== "GET")).toEqual([]);
		}
	});
	it("refuses capacity drift and malformed generations even when an artifact tag matches", async () => {
		for (const name of ["app-scaled-out", "app-wide-cpu"])
			expect(
				(await resolver().read?.(request(name), cloudRun().transport))?.outputs
					.ready,
			).toBe(false);
		expect(
			(
				await resolver().read?.(
					request(),
					answeringRead(cloudRun(), {
						...ready,
						generation: true,
						observedGeneration: true,
					}),
				)
			)?.outputs.ready,
		).toBe(false);
	});
	it("never retires a reused name carrying another artifact", async () => {
		const world = cloudRun();
		await expect(
			resolver().delete(request("app-other-artifact"), world.transport),
		).rejects.toThrow(/artifact/);
		expect(world.calls.filter((call) => call.method !== "GET")).toEqual([]);
	});
	it("recognizes equivalent CPU and memory quantities without reconfiguration", async () => {
		expect(
			(await resolver().read?.(request("app-equivalent"), cloudRun().transport))
				?.outputs.ready,
		).toBe(true);
	});
	it("reports a request the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(PACT);
		await resolver()
			.read?.(request("app-unrecorded"), world.transport)
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["unmatched-path"]);
		const refused = pactBackedTransport(PACT);
		await gcpResolverRegistry({
			projectId: "hosting-test",
			resolveCredential: async () => "another-token",
			operationPoll: { attempts: 1 },
		})
			.get(GCP_CLOUD_RUN_PRODUCT_ID)
			?.read?.(request(), refused.transport);
		expect(
			refused.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});
});
