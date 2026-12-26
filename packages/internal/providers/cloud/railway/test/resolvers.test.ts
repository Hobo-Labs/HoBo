import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
	HttpTransport,
	ResolveRequest,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";
import {
	type PactDocument,
	type PactRequest,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createRailwayDeploymentClient,
	RAILWAY_GRAPHQL_ENDPOINT,
	RAILWAY_SERVICE_PRODUCT_ID,
	type RailwayResolverOptions,
	railwayResolverRegistry,
} from "../src/index.js";

const TOKEN = "private-test-project-token";
const FOREIGN_TOKEN = "private-test-foreign-project-token";
const options = {
	projectId: "project-one",
	environmentId: "environment-one",
	resolveCredential: async () => TOKEN,
};
const PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-railway-hosting.pact.json", import.meta.url),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);
const RUNNING = "read a running deployment of the pinned commit";
const AFTER_STOP: PactDocument = {
	...PACT,
	interactions: PACT.interactions.filter(
		(interaction) => interaction.description !== RUNNING,
	),
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function railway(pact: PactDocument = PACT): PactWorld {
	const world = pactBackedTransport(pact);
	worlds.push(world);
	return world;
}

function request(
	deploymentId = "deployment-one",
	overrides: Partial<ResolveRequest> = {},
): ResolveRequest {
	return {
		ref: {
			slot: "service",
			productId: RAILWAY_SERVICE_PRODUCT_ID,
			logicalId: "app",
			physicalId: deploymentId,
		},
		desired: {
			projectId: options.projectId,
			environmentId: options.environmentId,
			serviceId: "service-one",
			deploymentId,
			commitSha: "a".repeat(40),
		},
		credentialRef: "vault://railway/project",
		...overrides,
	};
}

function graphqlDocument(call: TransportRequest): string {
	const document = parseJsonObject(call.body ?? "").query;
	if (!isJsonString(document)) throw new Error("missing GraphQL query");
	return document;
}

function answeringDeployment(
	world: PactWorld,
	deployment: JsonObject,
): HttpTransport {
	return async (call) =>
		graphqlDocument(call).includes("hoboDeployment(")
			? {
					status: 200,
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ data: { deployment } }),
				}
			: world.transport(call);
}

function afterStopMutation(before: PactWorld, after: PactWorld): HttpTransport {
	let stopped = false;
	return async (call) => {
		const answering = stopped ? after : before;
		const response = await answering.transport(call);
		if (graphqlDocument(call).includes("hoboStop")) stopped = true;
		return response;
	};
}

function mutations(calls: readonly PactRequest[]): readonly PactRequest[] {
	return calls.filter((call) => {
		const query = isJsonObject(call.body) ? call.body.query : undefined;
		return isJsonString(query) && query.startsWith("mutation");
	});
}

function runningDeployment(overrides: JsonObject): JsonObject {
	return {
		id: "deployment-one",
		projectId: options.projectId,
		environmentId: options.environmentId,
		serviceId: "service-one",
		status: "SUCCESS",
		deploymentStopped: false,
		url: "https://app.up.railway.app/",
		meta: { commitHash: "a".repeat(40) },
		...overrides,
	};
}

const RESPONSE_OUTSIDE_THE_CONTRACT = (status: number): TransportResponse => ({
	status,
	headers: { location: "https://evil.example/" },
	body: JSON.stringify({
		data: { serviceInstanceDeployV2: "deployment" },
		errors: [{ message: TOKEN }],
	}),
});

describe("Railway authenticated lifecycle", () => {
	it("emits only HTTP request documents declared by the hosting consumer pact", async () => {
		const declaredDocuments = new Set(
			PACT.interactions.map((interaction) =>
				isJsonObject(interaction.request.body)
					? interaction.request.body.query
					: undefined,
			),
		);
		expect(declaredDocuments.size).toBe(6);
		const reading = railway();
		const stopping = railway(AFTER_STOP);
		const client = createRailwayDeploymentClient(options);
		await client.read(request(), reading.transport);
		await client.deployOnce(request(), reading.transport);
		await client.stop(request(), afterStopMutation(reading, stopping));
		const emitted = new Set(
			[...reading.calls, ...stopping.calls].map((call) =>
				JSON.stringify(call.body),
			),
		);
		expect(emitted.size).toBe(6);
	});
	it("uses the project-token header at the pinned endpoint and observes scoped readiness", async () => {
		const api = railway();
		const result = await createRailwayDeploymentClient(options).read(
			request(),
			api.transport,
		);
		expect(result.outputs).toMatchObject({
			projectId: options.projectId,
			environmentId: options.environmentId,
			serviceId: "service-one",
			deploymentId: "deployment-one",
			ready: true,
			operationConfirmed: true,
			retirementConfirmed: false,
		});
		expect(
			api.calls.every(
				(call) =>
					call.path === new URL(RAILWAY_GRAPHQL_ENDPOINT).pathname &&
					call.headers?.["project-access-token"] === TOKEN &&
					call.headers.authorization === undefined,
			),
		).toBe(true);
		expect(JSON.stringify(result)).not.toContain(TOKEN);
		expect(mutations(api.calls)).toHaveLength(0);
	});
	it.each([
		"deployment-null-meta",
		"deployment-empty-meta",
		"deployment-other-commit",
	])(
		"requires observed pinned commit evidence for readiness: %s",
		async (deploymentId) => {
			const api = railway();
			const result = await createRailwayDeploymentClient(options).read(
				request(deploymentId),
				api.transport,
			);
			expect(result.outputs).toMatchObject({
				ready: false,
				commitMatches: false,
				lifecycleStatus: "pending",
			});
			expect(result.outputs.servingEndpoint).toBeUndefined();
			expect(mutations(api.calls)).toHaveLength(0);
		},
	);
	it.each([
		{
			label: "no meta field",
			deployment: runningDeployment({ meta: undefined }),
		},
		{
			label: "a branch name",
			deployment: runningDeployment({ meta: { commitHash: "main" } }),
		},
	])(
		"requires observed pinned commit evidence for readiness when the payload carries $label",
		async ({ deployment }) => {
			const api = railway();
			const result = await createRailwayDeploymentClient(options).read(
				request(),
				answeringDeployment(api, deployment),
			);
			expect(result.outputs).toMatchObject({
				ready: false,
				commitMatches: false,
				lifecycleStatus: "pending",
			});
			expect(result.outputs.servingEndpoint).toBeUndefined();
			expect(mutations(api.calls)).toHaveLength(0);
		},
	);
	it("deploys one pinned commit once and does not equate acknowledgement with readiness", async () => {
		const api = railway();
		const result = await createRailwayDeploymentClient(options).deployOnce(
			request(),
			api.transport,
		);
		expect(result.action).toBe("update");
		expect(result.outputs).toMatchObject({
			deploymentId: "deployment-new",
			ready: false,
			operationConfirmed: false,
		});
		expect(mutations(api.calls)).toHaveLength(1);
		const [deploy] = mutations(api.calls);
		expect(
			isJsonObject(deploy?.body) ? deploy.body.variables : undefined,
		).toEqual({
			serviceId: "service-one",
			environmentId: options.environmentId,
			commitSha: "a".repeat(40),
		});
	});
	it.each([
		"BUILDING",
		"DEPLOYING",
		"QUEUED",
		"WAITING",
		"SLEEPING",
		"INITIALIZING",
		"NEEDS_APPROVAL",
		"REMOVING",
	])("keeps %s deployments unready", async (status) => {
		const api = railway();
		expect(
			(
				await createRailwayDeploymentClient(options).read(
					request(`deployment-${status.toLowerCase().replace("_", "-")}`),
					api.transport,
				)
			).outputs,
		).toMatchObject({
			status,
			ready: false,
			operationConfirmed: false,
			retirementConfirmed: false,
		});
	});
	it.each(["BUILDING", "QUEUED", "REMOVING", "INITIALIZING", "NEEDS_APPROVAL"])(
		"does not turn zero currently running instances during %s into terminal absence",
		async (status) => {
			const api = railway();
			const result = await createRailwayDeploymentClient(options).read(
				request(`deployment-${status.toLowerCase().replace("_", "-")}-stopped`),
				api.transport,
			);
			expect(result.outputs).toMatchObject({
				status,
				ready: false,
				retirementConfirmed: false,
				absenceConfirmed: false,
				operationTerminal: false,
			});
		},
	);
	it("rejects a deployment response for another identity", async () => {
		const api = railway();
		await expect(
			createRailwayDeploymentClient(options).read(
				request(),
				answeringDeployment(
					api,
					runningDeployment({ id: "another-deployment" }),
				),
			),
		).rejects.toThrow("foreign deployment");
	});
	it("keeps missing deployment history uncertain", async () => {
		const api = railway();
		const result = await createRailwayDeploymentClient(options).read(
			request("deployment-pruned"),
			api.transport,
		);
		expect(result.outputs).toMatchObject({
			status: "UNKNOWN",
			ready: false,
			operationConfirmed: false,
			retirementConfirmed: false,
		});
	});
	it.each([
		"https://user:pass@app.up.railway.app/",
		"http://app.up.railway.app/",
		"https://app.up.railway.app/?token=sensitive",
	])("rejects unsafe endpoint evidence %s", async (url) => {
		const api = railway();
		await expect(
			createRailwayDeploymentClient(options).read(
				request(),
				answeringDeployment(api, runningDeployment({ url })),
			),
		).rejects.toThrow("credential-free HTTPS");
	});
	it("refuses a successful deployment without an endpoint as routing readiness", async () => {
		const api = railway();
		expect(
			(
				await createRailwayDeploymentClient(options).read(
					request("deployment-no-url"),
					api.transport,
				)
			).outputs.ready,
		).toBe(false);
	});
	it("refuses a token scoped to another project before any mutation", async () => {
		const api = railway();
		await expect(
			createRailwayDeploymentClient({
				...options,
				resolveCredential: async () => FOREIGN_TOKEN,
			}).deployOnce(request(), api.transport),
		).rejects.toThrow(/another|foreign/);
		expect(mutations(api.calls)).toHaveLength(0);
	});
	it("refuses a service of another project before any mutation", async () => {
		const api = railway();
		const transport: HttpTransport = async (call) =>
			graphqlDocument(call).includes("hoboService(")
				? {
						status: 200,
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							data: {
								service: {
									id: "service-one",
									projectId: "foreign",
									name: "app",
								},
							},
						}),
					}
				: api.transport(call);
		await expect(
			createRailwayDeploymentClient(options).deployOnce(request(), transport),
		).rejects.toThrow(/another|foreign/);
		expect(mutations(api.calls)).toHaveLength(0);
	});
	it("parses scope, identity, credential locators and pinned commits before network I/O", async () => {
		for (const raw of [
			request("deployment-one", { credentialRef: TOKEN }),
			request("deployment-one", {
				desired: { ...request().desired, serviceId: undefined },
			}),
			request("deployment-one", {
				desired: { ...request().desired, projectId: "foreign" },
			}),
			request("deployment-one", {
				desired: { ...request().desired, commitSha: "main" },
			}),
		]) {
			const api = railway();
			await expect(
				createRailwayDeploymentClient(options).deployOnce(raw, api.transport),
			).rejects.toThrow();
			expect(api.calls).toHaveLength(0);
		}
	});
	it("never retries an ambiguous deployment mutation and never echoes provider secrets", async () => {
		const api = railway();
		const lost: TransportRequest[] = [];
		const transport: HttpTransport = async (call) => {
			if (graphqlDocument(call).startsWith("mutation")) {
				lost.push(call);
				throw new Error(`lost reply includes ${TOKEN}`);
			}
			return api.transport(call);
		};
		let message = "";
		try {
			await createRailwayDeploymentClient(options).deployOnce(
				request(),
				transport,
			);
		} catch (error) {
			message = String(error);
		}
		expect(message).toContain("uncertain");
		expect(message).not.toContain(TOKEN);
		expect(lost).toHaveLength(1);
		expect(mutations(api.calls)).toHaveLength(0);
	});
	it.each([200, 429, 500, 302])(
		"does not accept partial GraphQL data or HTTP failure %i",
		async (status) => {
			const calls: TransportRequest[] = [];
			const transport: HttpTransport = async (call) => {
				calls.push(call);
				return RESPONSE_OUTSIDE_THE_CONTRACT(status);
			};
			await expect(
				createRailwayDeploymentClient(options).deployOnce(request(), transport),
			).rejects.toThrow();
			expect(calls).toHaveLength(1);
		},
	);
	it("stops only the scoped deployment and verifies retirement independently", async () => {
		const running = railway();
		const stopped = railway(AFTER_STOP);
		const result = await createRailwayDeploymentClient(options).stop(
			request(),
			afterStopMutation(running, stopped),
		);
		expect(result.outputs).toMatchObject({
			ready: false,
			retirementConfirmed: true,
		});
		const calls = [...running.calls, ...stopped.calls];
		expect(mutations(calls)).toHaveLength(1);
		const [stop] = mutations(calls);
		expect(isJsonObject(stop?.body) ? stop.body.variables : undefined).toEqual({
			id: "deployment-one",
		});
		expect(JSON.stringify(calls)).not.toContain("serviceDelete");
	});
	it("does not mistake REMOVED history for stopped instances", async () => {
		const api = railway();
		const result = await createRailwayDeploymentClient(options).read(
			request("deployment-removed-history"),
			api.transport,
		);
		expect(result.outputs).toMatchObject({
			retirementConfirmed: false,
			absenceConfirmed: false,
			ready: false,
		});
	});
	it("does not route a successful historical deployment whose instances have stopped", async () => {
		const api = railway();
		const result = await createRailwayDeploymentClient(options).read(
			request("deployment-stopped-instances"),
			api.transport,
		);
		expect(result.outputs).toMatchObject({
			retirementConfirmed: true,
			absenceConfirmed: true,
			operationTerminal: true,
			ready: false,
		});
	});
	it("keeps retirement pending after a stop ACK and converges after observed removal", async () => {
		const acknowledged = railway();
		const removed = railway(AFTER_STOP);
		const resolver = railwayResolverRegistry(options).get(
			RAILWAY_SERVICE_PRODUCT_ID,
		);
		if (!resolver) throw new Error("Railway resolver was not registered");
		await expect(
			resolver.delete(request(), acknowledged.transport),
		).rejects.toThrow("retirement is pending");
		expect(mutations(acknowledged.calls)).toHaveLength(1);
		await resolver.delete(request(), removed.transport);
		expect(mutations(removed.calls)).toHaveLength(0);
	});
	it("does not stop a deployment it found but never recorded", async () => {
		const api = railway();
		const { physicalId: _unrecorded, ...ref } = request().ref;
		await expect(
			createRailwayDeploymentClient(options).stop(
				request("deployment-one", { ref }),
				api.transport,
			),
		).rejects.toMatchObject({ code: "RESOLVER_OWNERSHIP_UNPROVEN" });
		expect(mutations(api.calls)).toHaveLength(0);
	});
	it("does not stop an unobserved deployment", async () => {
		const api = railway();
		await expect(
			createRailwayDeploymentClient(options).stop(
				request("deployment-pruned"),
				api.transport,
			),
		).rejects.toThrow("unobserved deployment");
		expect(mutations(api.calls)).toHaveLength(0);
	});
	it("reports a token the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(PACT);
		await createRailwayDeploymentClient({
			...options,
			resolveCredential: async () => "private-test-unrecorded-token",
		})
			.read(request(), world.transport)
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toContain("header-mismatch");
	});
	it("reports a deployment the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(PACT);
		await createRailwayDeploymentClient(options)
			.read(request("deployment-unrecorded"), world.transport)
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["body-mismatch"]);
	});
});

const PINNED_COMMIT = "a".repeat(40);
const answered = (data: JsonObject): TransportResponse => ({
	status: 200,
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ data }),
});

function railwayAnswering(changes: JsonObject = {}): HttpTransport {
	const scope = {
		projectId: options.projectId,
		environmentId: options.environmentId,
	};
	const answers: JsonObject = {
		projectToken: scope,
		service: { id: "service-one", projectId: options.projectId },
		serviceInstance: {
			serviceId: "service-one",
			environmentId: options.environmentId,
			latestDeployment: null,
		},
		serviceInstanceDeployV2: "deployment-new",
		deployment: runningDeployment({}),
		deploymentStop: true,
		...changes,
	};
	return async () => answered(answers);
}

function resolver(overrides: Partial<RailwayResolverOptions> = {}) {
	const found = railwayResolverRegistry({ ...options, ...overrides }).get(
		RAILWAY_SERVICE_PRODUCT_ID,
	);
	if (!found) throw new Error("Railway resolver was not registered");
	return found;
}

const refuseTransport: HttpTransport = async () => {
	throw new Error("a refused request reached Railway");
};

describe("Railway evidence the client refuses", () => {
	const client = createRailwayDeploymentClient(options);

	it.each<[string, JsonObject, string]>([
		["no stop evidence", { deploymentStopped: null }, "stop evidence"],
		["an unknown status", { status: "PAUSED" }, "status is not recognized"],
		["a URL that is not text", { url: 443 }, "URL is malformed"],
		["a relative URL", { url: "app.up.railway.app" }, "absolute HTTPS"],
	])("refuses a deployment with %s", async (_case, change, message) => {
		await expect(
			client.read(
				request(),
				railwayAnswering({ deployment: runningDeployment(change) }),
			),
		).rejects.toThrow(message);
	});

	it("reports a failed deployment as failed", async () => {
		const failed = runningDeployment({ status: "CRASHED" });
		const { outputs } = await client.read(
			request(),
			railwayAnswering({ deployment: failed }),
		);
		expect(outputs).toMatchObject({ lifecycleStatus: "failed", ready: false });
	});

	it("keeps the failure of a deployment that ran another commit", async () => {
		const failed = runningDeployment({ status: "FAILED", meta: {} });
		const { outputs } = await client.read(
			request(),
			railwayAnswering({ deployment: failed }),
		);
		expect(outputs).toMatchObject({
			lifecycleStatus: "failed",
			commitMatches: false,
		});
	});

	it("refuses to deploy into a foreign parent instance", async () => {
		await expect(
			client.deployOnce(
				request(),
				railwayAnswering({
					serviceInstance: {
						serviceId: "service-two",
						environmentId: options.environmentId,
					},
				}),
			),
		).rejects.toThrow("foreign parent service instance");
	});

	it("does not take an unacknowledged stop for one", async () => {
		await expect(
			client.stop(request(), railwayAnswering({ deploymentStop: false })),
		).rejects.toThrow("did not acknowledge deployment stop");
	});

	it("finds the deployment a previous observation recorded", async () => {
		const { deploymentId, ...desired } = request().desired;
		const { physicalId: _pinned, ...ref } = request().ref;
		const found = await client.read(
			{ ...request(), ref, desired, observed: { deploymentId } },
			railwayAnswering(),
		);
		expect(found.physicalId).toBe("deployment-one");
	});

	it("never sends an invalid token", async () => {
		await expect(
			createRailwayDeploymentClient({
				...options,
				resolveCredential: async () => "two\nlines",
			}).read(request(), refuseTransport),
		).rejects.toMatchObject({ code: "RESOLVER_CREDENTIAL_MISSING" });
	});
});

describe("Railway requests refused before any call", () => {
	const base = request();
	const creation = {
		projectId: options.projectId,
		environmentId: options.environmentId,
		serviceId: "service-one",
		commitSha: PINNED_COMMIT,
		operationId: "operation-one",
	};
	const unpinned = {
		slot: "service",
		productId: RAILWAY_SERVICE_PRODUCT_ID,
		logicalId: "app",
	} as const;

	it.each<[string, Partial<ResolveRequest>]>([
		["another product", { ref: { ...base.ref, productId: "railway.db/v1" } }],
		[
			"two deployment identities",
			{ desired: { ...base.desired, deploymentId: "deployment-two" } },
		],
		[
			"another project",
			{ desired: { ...base.desired, projectId: "project-two" } },
		],
	])("refuses %s", async (_case, change) => {
		const raw = request("deployment-one", change);
		await expect(resolver().read?.(raw, refuseTransport)).rejects.toMatchObject(
			{ code: "RESOLVER_PROVIDER_REJECTED" },
		);
		await expect(
			createRailwayDeploymentClient(options).read(raw, refuseTransport),
		).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
	});

	it.each<[string, JsonObject, string]>([
		["a branch", { commitSha: "main" }, "pinned full commit"],
		["no operation", { operationId: "" }, "stable operation identity"],
		["a setting it ignores", { region: "eu" }, "desired.region"],
		["no durable journal", {}, "durable identity storage"],
	])("refuses to create from %s", async (_case, change, message) => {
		await expect(
			resolver().reconcile(
				request("", { ref: unpinned, desired: { ...creation, ...change } }),
				refuseTransport,
			),
		).rejects.toThrow(message);
	});

	it("reports no deployment when none is named or journaled", async () => {
		expect(
			await resolver().read?.(
				request("", { ref: unpinned, desired: creation }),
				refuseTransport,
			),
		).toBeUndefined();
	});
});
