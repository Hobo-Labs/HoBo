import {
	guardMutations,
	parseResolveRequest,
	type ResolveRequest,
	ResolverError,
} from "@hobo/core";
import {
	describeResourceOwnership,
	type OwnershipWorld,
	resourceOwnershipViolations,
} from "@hobo/testing-conformance/cloud";
import { describe, expect, it } from "vitest";
import {
	GITHUB_PAGES_SITE_PRODUCT_ID,
	githubResolverRegistry,
} from "../src/index.js";
import {
	ARTIFACT_DIGEST,
	DEPLOYMENT_OWNER,
	type DesiredOverrides,
	githubWorld,
	memoryStore,
	OIDC,
	options,
	PHYSICAL,
	request,
	SITE_DEPLOY,
	SITE_V1,
	SITE_V2,
	type WorldOptions,
} from "./support/world.js";

const registry = githubResolverRegistry(
	options(
		memoryStore(...SITE_V1.blobs, ...SITE_V2.blobs, ...SITE_DEPLOY.blobs),
		{ resolveDeploymentOidcToken: async () => OIDC },
	),
);

const OTHER_OWNER = `sha256:${"b2".repeat(32)}`;
const FOREIGN_VERSION = "f".repeat(40);

const DEPLOYMENT = {
	publishMode: "pages-deployment",
	branch: undefined,
	path: undefined,
	artifactDigest: SITE_DEPLOY.digest,
	actionsArtifactId: 42,
	actionsArtifactDigest: ARTIFACT_DIGEST,
};

function pagesResolver() {
	const resolver = registry.get(GITHUB_PAGES_SITE_PRODUCT_ID);
	if (!resolver) throw new Error("GitHub Pages resolver is not registered");
	return resolver;
}

function requestFrom(
	desired: DesiredOverrides,
	{
		owner,
		physicalId,
		imports,
	}: { owner?: string; physicalId?: string; imports?: readonly string[] },
): ResolveRequest {
	const { ref, desired: parsed, credentialRef } = request(desired, physicalId);
	return parseResolveRequest({
		ref: { ...ref },
		desired: parsed,
		credentialRef,
		...(owner === undefined ? undefined : { owner }),
		...(imports === undefined ? undefined : { imports: [...imports] }),
	});
}

function ownershipWorld(
	proof: OwnershipWorld["proof"],
	settings: WorldOptions,
	desired: DesiredOverrides,
	seed: (world: ReturnType<typeof githubWorld>) => void,
): OwnershipWorld {
	const world = githubWorld(settings);
	return {
		proof,
		transport: world.transport,
		request: (identity) => requestFrom(desired, identity),
		seedForeign: () => seed(world),
		inventory: () => world.served(),
	};
}

describeResourceOwnership("GitHub Pages, branch mode", {
	registry,
	world: () => ownershipWorld("mark", {}, {}, (world) => world.foreignBranch()),
});

async function refusalCode(run: Promise<unknown>): Promise<string> {
	try {
		await run;
		return "no refusal";
	} catch (error) {
		return error instanceof ResolverError ? error.code : String(error);
	}
}

describe("GitHub Pages ownership outside the shared suite", () => {
	it.each([
		[`${PHYSICAL}#gh-pages`, "no refusal"],
		[`${PHYSICAL.toUpperCase()}#gh-pages`, "no refusal"],
		[`${PHYSICAL}#GH-PAGES`, "RESOLVER_OWNERSHIP_UNPROVEN"],
		[`${PHYSICAL}#main`, "RESOLVER_OWNERSHIP_UNPROVEN"],
		["gh-pages", "RESOLVER_OWNERSHIP_UNPROVEN"],
		[PHYSICAL, "RESOLVER_OWNERSHIP_UNPROVEN"],
	])(
		"with %s imported, publishing over an unmarked branch gives %s",
		async (name, expected) => {
			const world = githubWorld();
			await pagesResolver().reconcile(
				requestFrom({}, { physicalId: PHYSICAL }),
				world.transport,
			);
			const before = world.served();
			expect(
				await refusalCode(
					pagesResolver().reconcile(
						requestFrom(
							{ artifactDigest: SITE_V2.digest },
							{ owner: OTHER_OWNER, imports: [name] },
						),
						world.transport,
					),
				),
			).toBe(expected);
			expect(world.served() === before).toBe(expected !== "no refusal");
		},
	);

	it("names in the refusal exactly what to import", async () => {
		const world = githubWorld();
		world.foreignBranch();
		await expect(
			pagesResolver().reconcile(request(), world.transport),
		).rejects.toThrow(`add "${PHYSICAL}#gh-pages" to the names`);
	});

	it.each([
		["queued", true],
		["pending", true],
		["waiting", true],
		["in_progress", true],
		[undefined, true],
		["inactive", false],
		["failure", false],
		["error", false],
	])(
		"treats another deployment whose latest status is %s as occupying the site: %s",
		async (state, occupies) => {
			const world = githubWorld({ buildType: "workflow" });
			world.foreignDeployment(FOREIGN_VERSION);
			world.faults.latestDeploymentStates = state === undefined ? [] : [state];
			const run = pagesResolver().read?.(
				requestFrom(DEPLOYMENT, { owner: OTHER_OWNER }),
				world.transport,
			);
			expect(await refusalCode(Promise.resolve(run))).toBe(
				occupies ? "RESOLVER_OWNERSHIP_UNPROVEN" : "no refusal",
			);
			if (!occupies) return;
			const attempts = [
				["reconcile", { owner: OTHER_OWNER }],
				["delete", { owner: OTHER_OWNER, physicalId: PHYSICAL }],
			] as const;
			for (const [operation, identity] of attempts)
				expect(
					await refusalCode(
						pagesResolver()[operation](
							requestFrom(DEPLOYMENT, identity),
							world.transport,
						),
					),
				).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
			expect(world.mutations()).toHaveLength(0);
			world.assertPactHonoured();
		},
	);

	it("unpublishes a recorded site only while its own deployment is live", async () => {
		const world = githubWorld({ buildType: "workflow" });
		const created = await pagesResolver().reconcile(
			requestFrom(DEPLOYMENT, { owner: OTHER_OWNER }),
			world.transport,
		);
		world.setDeploymentStatus(created.outputs.pagesBuildVersion, "succeed");
		world.foreignDeployment(FOREIGN_VERSION);
		const before = world.mutations().length;
		const recorded = { owner: OTHER_OWNER, physicalId: created.physicalId };
		expect(
			await refusalCode(
				pagesResolver().delete(
					requestFrom(DEPLOYMENT, recorded),
					world.transport,
				),
			),
		).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(world.mutations()).toHaveLength(before);
		await pagesResolver().delete(
			requestFrom(DEPLOYMENT, { ...recorded, imports: [PHYSICAL] }),
			world.transport,
		);
		expect(world.pages()).toBeUndefined();
	});

	it("holds in /docs mode and in pages-deployment mode", async () => {
		const docs = { branch: "main", path: "/docs" };
		const resolver = pagesResolver();
		expect(
			await resourceOwnershipViolations({
				resolver,
				world: () =>
					ownershipWorld(
						"recorded-id",
						{ buildType: "workflow" },
						DEPLOYMENT,
						(world) => world.foreignDeployment(FOREIGN_VERSION),
					),
			}),
		).toEqual([]);
		const world = githubWorld({ sourceBranch: "main", sourcePath: "/docs" });
		await resolver.reconcile(
			requestFrom(docs, {
				owner: OTHER_OWNER,
			}),
			world.transport,
		);
		const before = world.served();
		for (const operation of ["reconcile", "delete"] as const)
			expect(
				await refusalCode(
					resolver[operation](
						request({ ...docs, artifactDigest: SITE_V2.digest }),
						world.transport,
					),
				),
			).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(world.served()).toBe(before);
		world.assertPactHonoured();
	});

	it("refuses a branch without a trailer even when its content already matches or its id was recorded", async () => {
		const world = githubWorld();
		await pagesResolver().reconcile(requestFrom({}, {}), world.transport);
		const mutations = world.mutations().length;
		for (const physicalId of [undefined, PHYSICAL])
			for (const operation of ["reconcile", "delete", "read"] as const)
				expect(
					await refusalCode(
						Promise.resolve(
							pagesResolver()[operation]?.(
								request({}, physicalId),
								world.transport,
							),
						),
					),
				).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(world.mutations()).toHaveLength(mutations);
		world.assertPactHonoured();
	});

	it("adds /docs beside a customer's files only once the branch is imported, and refuses once someone else changed the folder", async () => {
		const world = githubWorld({ sourceBranch: "main", sourcePath: "/docs" });
		const guarded = guardMutations(
			world.transport,
			GITHUB_PAGES_SITE_PRODUCT_ID,
		);
		const desired = { branch: "main", path: "/docs" };
		const docs = request(desired);
		world.foreignBranch("main", "Customer's own commit");
		const customerHead = world.head("main");
		for (const operation of ["reconcile", "read"] as const)
			expect(
				await refusalCode(
					Promise.resolve(pagesResolver()[operation]?.(docs, guarded)),
				),
			).toBe("RESOLVER_OWNERSHIP_UNPROVEN");
		expect(world.mutations()).toHaveLength(0);
		await pagesResolver().reconcile(
			requestFrom(desired, {
				owner: DEPLOYMENT_OWNER,
				imports: [`${PHYSICAL}#main`],
			}),
			guarded,
		);
		const published = world.commits.get(world.head("main"));
		expect(published?.parents).toEqual([customerHead]);
		expect([...(world.trees.get(published?.tree ?? "")?.keys() ?? [])]).toEqual(
			["README.md", "docs"],
		);
		expect((await pagesResolver().reconcile(docs, guarded)).action).toBe(
			"adopt",
		);
		const before = world.mutations().length;
		world.foreignBranch("main", "Customer edits docs");
		for (const operation of ["reconcile", "delete"] as const)
			expect(await refusalCode(pagesResolver()[operation](docs, guarded))).toBe(
				"RESOLVER_OWNERSHIP_UNPROVEN",
			);
		world.foreignBranch("main", "Customer replaces docs");
		expect(await refusalCode(pagesResolver().reconcile(docs, guarded))).toBe(
			"RESOLVER_PROVIDER_REJECTED",
		);
		expect(world.mutations()).toHaveLength(before);
		world.assertPactHonoured();
	});

	it("only observes a foreign site when the read names no owner", async () => {
		const world = githubWorld();
		world.foreignBranch();
		const observed = await pagesResolver().read?.(
			requestFrom({}, {}),
			world.transport,
		);
		expect(observed?.outputs.contentMatches).toBe(false);
	});

	it("keeps Pages when the customer moved it to another source", async () => {
		const world = githubWorld({ sourceBranch: "main" });
		expect(
			await refusalCode(pagesResolver().delete(request(), world.transport)),
		).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(world.mutations()).toHaveLength(0);
	});
});
