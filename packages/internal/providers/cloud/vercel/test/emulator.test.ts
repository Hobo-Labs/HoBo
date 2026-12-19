import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ResolveRequest } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";

import {
	VERCEL_PROJECT_PRODUCT_ID,
	vercelResolverRegistry,
} from "../src/index.js";

const TOKEN = "local-emulator-token";
const TEAM = "team_fixture_hobo";
const OTHER_TEAM = "team_fixture_other";
const PROJECT = "prj_fixture_storefront";
const PROJECT_BY_ID = `GET /v9/projects/${PROJECT}?teamId=${TEAM}`;
const NEW_PROJECT_BY_NAME = `GET /v9/projects/new-project?teamId=${TEAM}`;
const CREATE_PROJECT = `POST /v11/projects?teamId=${TEAM}`;

const PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-vercel-emulator-projects.pact.json",
		import.meta.url,
	),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

const PROJECT_LIFECYCLE: PactLifecycle = {
	initial: "seeded",
	created: "created",
	creates: [CREATE_PROJECT],
	answers: {
		updated: {
			[PROJECT_BY_ID]:
				"find the storefront project by id after its build command was updated",
		},
		deleted: {
			[PROJECT_BY_ID]: "find the storefront project by id after it was deleted",
		},
		created: {
			[NEW_PROJECT_BY_NAME]:
				"find new-project by name after creation, linked to a different repository",
		},
	},
	transitions: {
		[`PATCH /v9/projects/${PROJECT}?teamId=${TEAM}`]: "updated",
		[`DELETE /v9/projects/${PROJECT}?teamId=${TEAM}`]: "deleted",
		[CREATE_PROJECT]: "created",
	},
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function projectWorld(): PactWorld {
	return pactBackedTransport(PACT, { lifecycle: PROJECT_LIFECYCLE });
}

function fixture(world: PactWorld = projectWorld(), token = TOKEN) {
	const resolverFor = (teamId: string, authorized = true) => {
		const resolver = vercelResolverRegistry({
			teamId,
			resolveCredential: async () => token,
			verifyProjectControl: async (scope) =>
				authorized &&
				scope.teamId === TEAM &&
				scope.projectId === PROJECT &&
				scope.operationId === "emulator-op",
			verifyProjectDeletion: async (scope) =>
				authorized &&
				scope.teamId === TEAM &&
				scope.projectId === PROJECT &&
				scope.operationId === "emulator-op",
			mutationJournal: {
				persistence: "durable-cas",
				claim: async () => ({ status: "claimed" }),
				acknowledge: async () => {},
				uncertain: async () => {},
			},
		}).get(VERCEL_PROJECT_PRODUCT_ID);
		if (!resolver) throw new Error("project resolver is missing");
		return resolver;
	};
	const request: ResolveRequest = {
		ref: {
			slot: "web",
			productId: VERCEL_PROJECT_PRODUCT_ID,
			logicalId: "storefront",
		},
		desired: { framework: "nextjs", operationId: "emulator-op" },
		credentialRef: "hobo-token://vercel/emulator",
	};
	const pinned: ResolveRequest = {
		...request,
		ref: { ...request.ref, physicalId: PROJECT },
	};
	return { world, transport: world.transport, request, pinned, resolverFor };
}

function contractFixture() {
	const f = fixture();
	worlds.push(f.world);
	return f;
}

describe("Vercel project resolver against the documented project API", () => {
	it("adopts, updates, reads and deletes the same scoped project", async () => {
		const f = contractFixture();
		const resolver = f.resolverFor(TEAM);
		const adopted = await resolver.reconcile(f.request, f.transport);
		expect(adopted.action).toBe("adopt");
		expect(adopted.physicalId).toBe(PROJECT);

		const pinned = {
			...f.request,
			ref: { ...f.request.ref, physicalId: adopted.physicalId },
			desired: { ...f.request.desired, buildCommand: "pnpm build" },
		};
		const updated = await resolver.reconcile(pinned, f.transport);
		expect(updated.action).toBe("update");
		expect(updated.outputs.buildCommand).toBe("pnpm build");
		expect((await resolver.reconcile(pinned, f.transport)).action).toBe("noop");
		expect((await resolver.read?.(pinned, f.transport))?.outputs).toMatchObject(
			{
				id: PROJECT,
				accountId: TEAM,
				buildCommand: "pnpm build",
			},
		);

		await resolver.delete(pinned, f.transport);
		expect(await resolver.read?.(pinned, f.transport)).toBeUndefined();
		await resolver.delete(pinned, f.transport);
		expect(
			f.world.calls.filter((call) => call.method === "PATCH"),
		).toHaveLength(1);
		expect(
			f.world.calls.filter((call) => call.method === "DELETE"),
		).toHaveLength(1);
		expect(f.world.state()).toBe("deleted");
	});

	it("refuses adoption and deletion without independent authorization", async () => {
		const f = contractFixture();
		const resolver = f.resolverFor(TEAM, false);
		await expect(resolver.reconcile(f.request, f.transport)).rejects.toThrow(
			/project control authorization/u,
		);
		await expect(resolver.delete(f.pinned, f.transport)).rejects.toThrow(
			/independent deletion authorization/u,
		);
		expect(f.world.calls.every((call) => call.method === "GET")).toBe(true);
		expect(
			await f.resolverFor(TEAM).read?.(f.pinned, f.transport),
		).toBeDefined();
	});

	it("refuses to claim a Git-linked creation when readback has an incompatible link", async () => {
		const f = contractFixture();
		const request: ResolveRequest = {
			...f.request,
			ref: { ...f.request.ref, logicalId: "new-project" },
			desired: { ...f.request.desired, repository: "hobo/example" },
		};
		const resolver = f.resolverFor(TEAM);
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			/different Git repository/u,
		);
		await expect(resolver.reconcile(request, f.transport)).rejects.toThrow(
			/different Git repository/u,
		);
		const posts = f.world.calls.filter((call) => call.method === "POST");
		expect(posts).toHaveLength(1);
		expect(
			new URL(posts[0]?.path ?? "", "https://api.vercel.com").pathname,
		).toBe("/v11/projects");
		expect(f.world.countCreates()).toBe(1);
	});

	it("does not mutate a project belonging to another team", async () => {
		const f = contractFixture();
		const resolver = f.resolverFor(OTHER_TEAM);
		await expect(resolver.reconcile(f.pinned, f.transport)).rejects.toThrow();
		await resolver.delete(f.pinned, f.transport);
		expect(f.world.calls.every((call) => call.method === "GET")).toBe(true);
		expect(
			await f.resolverFor(TEAM).read?.(f.pinned, f.transport),
		).toBeDefined();
	});

	it("reports a request carrying a credential the contract does not record", async () => {
		const f = fixture(projectWorld(), "unrecorded-token");
		await f.resolverFor(TEAM).read?.(f.pinned, f.transport);
		expect(f.world.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "header-mismatch", method: "GET" }),
		]);
	});

	it("reports an update body the contract does not record", async () => {
		const f = fixture();
		const pinned = {
			...f.pinned,
			desired: { ...f.pinned.desired, buildCommand: "npm run build" },
		};
		await f.resolverFor(TEAM).reconcile(pinned, f.transport);
		expect(f.world.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "body-mismatch", method: "PATCH" }),
		]);
	});
});
