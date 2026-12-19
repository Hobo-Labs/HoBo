import assert from "node:assert/strict";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, it } from "vitest";
import managementPactJson from "../contracts/provider-convex-management.pact.json" with {
	type: "json",
};
import {
	ConvexManagementCredentialsError,
	createConvexManagementClient,
	describeConvexTarget,
} from "../src/index.js";

const pact = parsePactDocument(
	managementPactJson,
	"contracts/provider-convex-management.pact.json",
);
const TOKEN = "convex-client-team-token";
const PROJECT = "7777";

const worlds: PactWorld[] = [];
function managementApi() {
	const world = pactBackedTransport(pact);
	worlds.push(world);
	return world;
}

afterEach(() => {
	for (const world of worlds.splice(0)) {
		assert.equal(world.countUnmatched(), 0);
		assert.deepEqual(world.fidelityViolations(), []);
	}
});

describe("management API — credential-gated, fail-closed", () => {
	it("refuses unsafe management targets before any credentialed request", () => {
		for (const apiBase of [
			"http://api.convex.dev/v1",
			"https://user:password@api.convex.dev/v1",
			"https://api.convex.dev/v1?forward=evil",
			"https://api.convex.dev/v1#evil",
		]) {
			assert.throws(
				() => createConvexManagementClient({ teamAccessToken: TOKEN, apiBase }),
				/management API base/u,
			);
		}
	});
	it("refuses a project id that is not a Convex project id", () => {
		for (const projectId of ["../teams/1", "0", "77a"])
			assert.throws(
				() =>
					createConvexManagementClient({ teamAccessToken: TOKEN, projectId }),
				/project id/u,
			);
	});
	it("forbids credentialed redirect following", async () => {
		const world = managementApi();
		const redirects: (RequestRedirect | undefined)[] = [];
		const client = createConvexManagementClient({
			teamAccessToken: TOKEN,
			projectId: PROJECT,
			fetchImpl: (url, init) => {
				redirects.push(init?.redirect);
				return world.fetchImpl(url, init);
			},
		});
		await client.listDeployments();
		assert.deepEqual(redirects, ["error"]);
	});
	it("fails closed without a team access token (never a silent no-op)", async () => {
		const world = managementApi();
		const client = createConvexManagementClient({
			projectId: PROJECT,
			fetchImpl: world.fetchImpl,
		});
		assert.equal(client.live, false);
		await assert.rejects(
			() => client.listDeployments(),
			(error) =>
				error instanceof ConvexManagementCredentialsError &&
				error.message.includes("owner://CONVEX_TEAM_ACCESS_TOKEN") &&
				error.message.includes("team access token"),
		);
		assert.equal(world.calls.length, 0);
	});
	it("fails closed without the bound project before any request", async () => {
		const world = managementApi();
		const client = createConvexManagementClient({
			teamAccessToken: TOKEN,
			fetchImpl: world.fetchImpl,
		});
		await assert.rejects(() => client.listDeployments(), /project-scoped/u);
		assert.equal(world.calls.length, 0);
	});

	it("lists the bound project's deployments with a bearer token", async () => {
		const world = managementApi();
		const client = createConvexManagementClient({
			teamAccessToken: TOKEN,
			projectId: PROJECT,
			fetchImpl: world.fetchImpl,
		});
		assert.deepEqual(await client.listDeployments(), [
			{
				name: "happy-otter-123",
				url: "https://happy-otter-123.convex.cloud",
				deploymentType: "prod",
			},
			{
				name: "quiet-heron-456",
				url: "https://quiet-heron-456.convex.cloud",
				deploymentType: "dev",
			},
		]);
		assert.deepEqual(
			world.calls.map(({ method, path }) => `${method} ${path}`),
			["GET /v1/projects/7777/list_deployments"],
		);
	});

	it("creates a referenced deployment in the bound project", async () => {
		const world = managementApi();
		const client = createConvexManagementClient({
			teamAccessToken: TOKEN,
			projectId: PROJECT,
			fetchImpl: world.fetchImpl,
		});
		assert.deepEqual(
			await client.createDeployment({
				type: "dev",
				reference: " checkout-preview ",
			}),
			{
				name: "brave-lynx-789",
				url: "https://brave-lynx-789.convex.cloud",
				deploymentType: "dev",
			},
		);
	});

	it("reports a token the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(pact);
		await createConvexManagementClient({
			teamAccessToken: "convex-unrecorded-token",
			projectId: PROJECT,
			fetchImpl: world.fetchImpl,
		})
			.listDeployments()
			.catch(() => undefined);
		assert.deepEqual(
			world.fidelityViolations().map(({ kind }) => kind),
			["header-mismatch"],
		);
	});

	it("parse-don't-validate rejects malformed deployment payloads", async () => {
		const client = createConvexManagementClient({
			teamAccessToken: TOKEN,
			projectId: PROJECT,
			fetchImpl: async () =>
				new Response(JSON.stringify([{ name: "x" }]), {
					status: 200,
				}),
		});
		await assert.rejects(
			() => client.listDeployments(),
			/missing deploymentUrl/u,
		);
	});

	it("preflight inspects env presence only", () => {
		assert.deepEqual(describeConvexTarget({}), {
			live: false,
			missing: ["CONVEX_TEAM_ACCESS_TOKEN"],
		});
		assert.deepEqual(
			describeConvexTarget({ CONVEX_TEAM_ACCESS_TOKEN: "present" }),
			{
				live: true,
				missing: [],
			},
		);
	});
});
