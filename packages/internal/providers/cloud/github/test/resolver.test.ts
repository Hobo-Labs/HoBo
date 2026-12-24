import {
	parseResolveOutcome,
	type ResolveOutcome,
	ResolverError,
	type ResourceResolver,
} from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	GITHUB_BLOB_UPLOAD_MAX_BYTES,
	GITHUB_PAGES_SITE_PRODUCT_ID,
	GithubPagesRefusal,
	type GithubPagesResolverOptions,
	githubResolverRegistry,
	loadSiteContent,
	parseGithubApiBinding,
	parseStaticSiteTree,
} from "../src/index.js";
import {
	ARTIFACT_DIGEST,
	digestOf,
	githubWorld,
	memoryStore,
	OIDC,
	OWNER,
	options,
	RELEASE_COMMIT_MESSAGE,
	RELEASE_SITE,
	REPO,
	request,
	SITE_DEPLOY,
	SITE_V1,
	SITE_V2,
	siteBuild,
	TOKEN,
} from "./support/world.js";

const PHYSICAL = `${OWNER}/${REPO}`;

function resolverFor(
	overrides: Partial<GithubPagesResolverOptions> = {},
	store = memoryStore(...SITE_V1.blobs, ...SITE_V2.blobs, ...SITE_DEPLOY.blobs),
): ResourceResolver {
	const resolver = githubResolverRegistry(options(store, overrides)).get(
		GITHUB_PAGES_SITE_PRODUCT_ID,
	);
	if (!resolver) throw new Error("GitHub Pages resolver is not registered");
	return resolver;
}

function parsed(outcome: ResolveOutcome | undefined) {
	return parseResolveOutcome(JSON.parse(JSON.stringify(outcome)));
}

async function refusal(promise: Promise<unknown>): Promise<ResolverError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof ResolverError) return error;
		throw error;
	}
	throw new Error("expected a refusal");
}

function reasonOf(error: ResolverError): string | undefined {
	return error instanceof GithubPagesRefusal ? error.reason : undefined;
}

async function treeOf(build: typeof SITE_V1) {
	const site = await loadSiteContent(
		parseStaticSiteTree(build.index, build.digest),
		memoryStore(...build.blobs).get,
	);
	return site.treeSha;
}

describe("branch mode: converge by compare-and-swap commit", () => {
	it("creates the publishing branch, reports building until the Pages build is built, then converges", async () => {
		const world = githubWorld();
		const resolver = resolverFor();
		const first = parsed(await resolver.reconcile(request(), world.transport));
		const expected = await treeOf(SITE_V1);
		expect(first.action).toBe("create");
		expect(first.physicalId).toBe(PHYSICAL);
		expect(world.publishedTree()).toBe(expected);
		expect(first.outputs).toMatchObject({
			treeSha: expected,
			publishedTreeSha: expected,
			contentMatches: true,
			pagesBuildStatus: "building",
			ready: false,
			operationConfirmed: true,
			lifecycleStatus: "building",
		});
		world.finishBuild("built");
		const before = world.mutations().length;
		const second = parsed(
			await resolver.reconcile(request({}, PHYSICAL), world.transport),
		);
		expect(second.action).toBe("noop");
		expect(second.outputs).toMatchObject({
			ready: true,
			lifecycleStatus: "ready",
			pagesBuildStatus: "built",
			headCommitSha: world.refs.get("gh-pages"),
		});
		expect(world.mutations().length).toBe(before);
		world.assertPactHonoured();
	});

	it("adopts a branch that already holds the build tree without writing anything", async () => {
		const world = githubWorld();
		await resolverFor().reconcile(request(), world.transport);
		world.finishBuild();
		const writes = world.mutations().length;
		const adopted = parsed(
			await resolverFor().reconcile(request(), world.transport),
		);
		expect(adopted.action).toBe("adopt");
		expect(adopted.outputs.ready).toBe(true);
		expect(world.mutations().length).toBe(writes);
		world.assertPactHonoured();
	});

	it("updates to a new build on top of the observed head, uploading only blobs the branch lacks", async () => {
		const world = githubWorld();
		const resolver = resolverFor();
		await resolver.reconcile(request(), world.transport);
		world.finishBuild();
		const oldHead = world.refs.get("gh-pages");
		const mark = world.requests.length;
		const outcome = parsed(
			await resolver.reconcile(
				request({ artifactDigest: SITE_V2.digest }, PHYSICAL),
				world.transport,
			),
		);
		expect(outcome.action).toBe("update");
		expect(world.publishedTree()).toBe(await treeOf(SITE_V2));
		const pass = world.requests.slice(mark);
		// site.css is unchanged and already on the branch: two new blobs, not three.
		expect(
			pass.filter((entry) => entry.url.endsWith("/git/blobs")),
		).toHaveLength(2);
		const patch = pass.find((entry) => entry.method === "PATCH");
		expect(JSON.parse(patch?.body ?? "{}")).toMatchObject({ force: false });
		const head = world.head();
		expect(world.commits.get(head)?.parents).toEqual([oldHead]);
		expect(world.commits.get(head)?.message).toBe(
			`Publish ${SITE_V2.digest} (HoBo.CD)`,
		);
		world.assertPactHonoured();
	});

	it("publishes into /docs and keeps every other file on the branch", async () => {
		const world = githubWorld({ sourceBranch: "main", sourcePath: "/docs" });
		const resolver = resolverFor();
		// Seed main with a README the site must not disturb.
		await resolver.reconcile(
			request({ branch: "main", path: "/docs" }),
			world.transport,
		);
		const root = world.commits.get(world.head("main"))?.tree ?? "";
		expect(world.trees.get(root)?.has("docs")).toBe(true);
		const outcome = parsed(
			await resolver.reconcile(
				request({
					branch: "main",
					path: "/docs",
					artifactDigest: SITE_V2.digest,
				}),
				world.transport,
			),
		);
		expect(outcome.action).toBe("update");
		expect(world.publishedTree("main", "/docs")).toBe(await treeOf(SITE_V2));
		expect(outcome.outputs.publishedTreeSha).toBe(await treeOf(SITE_V2));
		world.assertPactHonoured();
	});

	it("asks for a Pages build when the published content has none, and only on a pass that pushed nothing", async () => {
		const world = githubWorld();
		world.faults.autoBuild = false;
		const resolver = resolverFor();
		const pushed = parsed(await resolver.reconcile(request(), world.transport));
		expect(pushed.outputs.pagesBuildStatus).toBeNull();
		expect(
			world.requests.some(
				(entry) =>
					entry.url.endsWith("/pages/builds") && entry.method === "POST",
			),
		).toBe(false);
		const requested = parsed(
			await resolver.reconcile(request(), world.transport),
		);
		expect(requested.outputs).toMatchObject({
			pagesBuildStatus: "queued",
			ready: false,
		});
		world.finishBuild();
		const ready = parsed(await resolver.reconcile(request(), world.transport));
		expect(ready.outputs.ready).toBe(true);
		world.assertPactHonoured();
	});
});

describe("branch mode: ambiguous outcomes are resolved by observation (I5)", () => {
	it("converges when the ref update landed but its reply was lost", async () => {
		const world = githubWorld();
		world.faults.dropReply = "/git/refs";
		const outcome = parsed(
			await resolverFor().reconcile(request(), world.transport),
		);
		expect(outcome.action).toBe("create");
		expect(outcome.outputs.contentMatches).toBe(true);
		world.assertPactHonoured();
	});

	it("refuses as not observable when the ref update never landed, and the next pass publishes", async () => {
		const world = githubWorld();
		await resolverFor().reconcile(request(), world.transport);
		world.finishBuild();
		world.faults.lostBefore = "/git/refs/heads/";
		const error = await refusal(
			resolverFor().reconcile(
				request({ artifactDigest: SITE_V2.digest }),
				world.transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(error.message).toMatch(/not observable.*reply was lost/u);
		expect(reasonOf(error)).toBe("github-reply-lost");
		expect(world.publishedTree()).toBe(await treeOf(SITE_V1));
		const retried = parsed(
			await resolverFor().reconcile(
				request({ artifactDigest: SITE_V2.digest }),
				world.transport,
			),
		);
		expect(retried.action).toBe("update");
		expect(world.publishedTree()).toBe(await treeOf(SITE_V2));
		world.assertPactHonoured();
	});

	it("resolves a lost blob reply by looking the blob up by its id", async () => {
		const world = githubWorld();
		world.faults.dropReply = "/git/blobs";
		const outcome = parsed(
			await resolverFor().reconcile(request(), world.transport),
		);
		expect(outcome.outputs.contentMatches).toBe(true);
		expect(
			world.requests.some(
				(entry) =>
					entry.method === "GET" &&
					/\/git\/blobs\/[0-9a-f]{40}$/u.test(entry.url),
			),
		).toBe(true);
		world.assertPactHonoured();
	});

	it("finds a stored blob whose reply is over the response cap", async () => {
		const world = githubWorld();
		world.faults.dropReply = "/git/blobs";
		world.faults.oversizeReads = "/git/blobs/";
		const outcome = parsed(
			await resolverFor().reconcile(request(), world.transport),
		);
		expect(outcome.outputs.contentMatches).toBe(true);
		world.assertPactHonoured();
	});

	it("refuses any other read whose reply is over the response cap", async () => {
		const world = githubWorld();
		world.faults.oversizeReads = "/pages";
		const error = await refusal(
			resolverFor().reconcile(request(), world.transport),
		);
		expect(reasonOf(error)).toBe("github-reply-lost");
		expect(error.message).toContain("GET /pages returned more than");
	});

	it("names the method and status of an upload GitHub refuses, and the next pass publishes", async () => {
		const world = githubWorld();
		const resolver = resolverFor({}, memoryStore(...RELEASE_SITE.blobs));
		const release = request({
			artifactDigest: RELEASE_SITE.digest,
			commitMessage: RELEASE_COMMIT_MESSAGE,
		});
		world.faults.status = { prefix: "/git/blobs", status: 422 };
		const error = await refusal(resolver.reconcile(release, world.transport));
		expect(error).toMatchObject({
			code: "RESOLVER_PROVIDER_REJECTED",
			reason: "github-http-status",
			httpStatus: "POST:422",
		});
		const retried = parsed(await resolver.reconcile(release, world.transport));
		expect(retried.outputs.contentMatches).toBe(true);
		world.assertPactHonoured();
	});

	it.each(["/git/trees", "/git/commits", "/git/refs/heads/"])(
		"sends a write to %s again within the pass when GitHub does not take it",
		async (path) => {
			const world = githubWorld();
			await resolverFor().reconcile(request(), world.transport);
			world.finishBuild();
			world.faults.lostBefore = path;
			const outcome = parsed(
				await resolverFor({ retryDelaysMs: [0] }).reconcile(
					request({ artifactDigest: SITE_V2.digest }),
					world.transport,
				),
			);
			expect(outcome.action).toBe("update");
			expect(world.faults.lostBefore).toBeUndefined();
			expect(world.publishedTree()).toBe(await treeOf(SITE_V2));
			world.assertPactHonoured();
		},
	);

	it("uploads a file again within the pass after a 422", async () => {
		const world = githubWorld();
		world.faults.status = { prefix: "/git/blobs", status: 422 };
		const outcome = parsed(
			await resolverFor(
				{ retryDelaysMs: [0] },
				memoryStore(...RELEASE_SITE.blobs),
			).reconcile(
				request({
					artifactDigest: RELEASE_SITE.digest,
					commitMessage: RELEASE_COMMIT_MESSAGE,
				}),
				world.transport,
			),
		);
		expect(outcome.outputs.contentMatches).toBe(true);
		world.assertPactHonoured();
	});

	it("does not send a refused permission again", async () => {
		const world = githubWorld({ writable: false });
		const error = await refusal(
			resolverFor({ retryDelaysMs: [0, 0] }).reconcile(
				request(),
				world.transport,
			),
		);
		expect(reasonOf(error)).toBe("github-permission-missing");
		expect(world.mutations()).toHaveLength(1);
	});

	it("refuses a file over GitHub's blob limit before it writes anything", async () => {
		const world = githubWorld();
		const large = siteBuild({
			"index.html": "x".repeat(GITHUB_BLOB_UPLOAD_MAX_BYTES + 1),
		});
		const error = await refusal(
			resolverFor({}, memoryStore(...large.blobs)).reconcile(
				request({ artifactDigest: large.digest }),
				world.transport,
			),
		);
		expect(error).toMatchObject({
			code: "RESOLVER_PRODUCT_UNSUPPORTED",
			reason: "github-file-too-large",
		});
		expect(error.message).toContain('"index.html"');
		expect(world.requests.filter((entry) => entry.method !== "GET")).toEqual(
			[],
		);
	});

	it("refuses a non-fast-forward with a typed reason when another writer moved the branch", async () => {
		const world = githubWorld();
		await resolverFor().reconcile(request(), world.transport);
		world.faults.racingWriter = true;
		const error = await refusal(
			resolverFor().reconcile(
				request({ artifactDigest: SITE_V2.digest }),
				world.transport,
			),
		);
		expect(reasonOf(error)).toBe("github-ref-not-fast-forward");
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		// The foreign commit was not overwritten.
		expect(world.commits.get(world.head())?.message).toBe("foreign writer");
		world.assertPactHonoured();
	});
});

describe("branch mode: the ref compare-and-swap", () => {
	it("refuses, without moving the ref, when another writer rewinds the branch between observe and update", async () => {
		const world = githubWorld();
		const resolver = resolverFor();
		await resolver.reconcile(request(), world.transport);
		await resolver.reconcile(
			request({ artifactDigest: SITE_V2.digest }),
			world.transport,
		);
		const observedHead = world.head();
		const ancestor = world.commits.get(observedHead)?.parents[0];
		expect(ancestor).toBeDefined();
		// Publishing V1 again: the commit is built on the observed head, and the
		// branch is rewound to its parent before the ref moves. A fast-forward
		// from the rewound head would silently restore the dropped commit.
		world.faults.rewindOnCommit = true;
		const mark = world.requests.length;
		const error = await refusal(resolver.reconcile(request(), world.transport));
		expect(reasonOf(error)).toBe("github-ref-not-fast-forward");
		expect(world.head()).toBe(ancestor);
		expect(
			world.requests.slice(mark).filter((entry) => entry.method === "PATCH"),
		).toHaveLength(0);
		world.assertPactHonoured();
	});

	it("refuses a 422 non-fast-forward reply as a typed refusal even when the head reads back unchanged", async () => {
		const world = githubWorld();
		await resolverFor().reconcile(request(), world.transport);
		world.faults.status = {
			prefix: "/git/refs/heads/",
			status: 422,
			message: "Update is not a fast forward",
		};
		const error = await refusal(
			resolverFor().reconcile(
				request({ artifactDigest: SITE_V2.digest }),
				world.transport,
			),
		);
		expect(reasonOf(error)).toBe("github-ref-not-fast-forward");
		world.assertPactHonoured();
	});
});

describe("Builds content loading", () => {
	it("keeps no file bytes in the computed site content", async () => {
		const site = await loadSiteContent(
			parseStaticSiteTree(SITE_V1.index, SITE_V1.digest),
			memoryStore(...SITE_V1.blobs).get,
		);
		for (const blob of site.blobs) expect(blob).not.toHaveProperty("bytes");
	});

	it("reads the build once per digest: steady passes and reads load no file blob", async () => {
		const store = memoryStore(...SITE_V1.blobs, ...SITE_V2.blobs);
		const resolver = resolverFor({}, store);
		const world = githubWorld();
		await resolver.reconcile(request(), world.transport);
		world.finishBuild();
		store.reads.length = 0;
		const steady = parsed(
			await resolver.reconcile(request({}, PHYSICAL), world.transport),
		);
		await resolver.read?.(request({}, PHYSICAL), world.transport);
		expect(steady.outputs.ready).toBe(true);
		expect(store.reads).toEqual([]);
		await resolver.reconcile(
			request({ artifactDigest: SITE_V2.digest }, PHYSICAL),
			world.transport,
		);
		const files = new Set(store.reads.filter((d) => d !== SITE_V2.digest));
		expect(files.size).toBe(3);
		expect(store.reads.length).toBeLessThanOrEqual(1 + 3 + 2);
		world.assertPactHonoured();
	});
});

describe("typed refusals", () => {
	it("refuses when Pages is disabled, with zero mutations", async () => {
		const world = githubWorld({ pages: false });
		const error = await refusal(
			resolverFor().reconcile(request(), world.transport),
		);
		expect(reasonOf(error)).toBe("github-pages-disabled");
		expect(world.mutations()).toHaveLength(0);
		world.assertPactHonoured();
	});

	it("refuses when Pages publishes from another branch, path or from Actions", async () => {
		for (const world of [
			githubWorld({ sourceBranch: "main" }),
			githubWorld({ sourcePath: "/docs" }),
			githubWorld({ buildType: "workflow" }),
		]) {
			const error = await refusal(
				resolverFor().reconcile(request(), world.transport),
			);
			expect(reasonOf(error)).toBe("github-pages-source-mismatch");
			expect(world.mutations()).toHaveLength(0);
			world.assertPactHonoured();
		}
	});

	it("publishes when GET /repos reports permissions.push false but writes succeed", async () => {
		const world = githubWorld({ push: false });
		const outcome = parsed(
			await resolverFor().reconcile(request(), world.transport),
		);
		expect(outcome.action).toBe("create");
		expect(world.publishedTree()).toBe(await treeOf(SITE_V1));
		world.assertPactHonoured();
	});

	it("refuses github-permission-missing when a write returns 403", async () => {
		const world = githubWorld({ push: false, writable: false });
		const error = await refusal(
			resolverFor().reconcile(request(), world.transport),
		);
		expect(reasonOf(error)).toBe("github-permission-missing");
		world.assertPactHonoured();
	});

	it("refuses a rejected credential and a rate limit with distinct reasons", async () => {
		const world = githubWorld();
		const rejected = await refusal(
			resolverFor({ resolveCredential: async () => "ghp_revoked" }).reconcile(
				request(),
				world.transport,
			),
		);
		expect(reasonOf(rejected)).toBe("github-credential-rejected");
		expect(rejected.code).toBe("RESOLVER_CREDENTIAL_MISSING");
		world.faults.rateLimitOnce = true;
		expect(
			reasonOf(
				await refusal(resolverFor().reconcile(request(), world.transport)),
			),
		).toBe("github-rate-limited");
		world.assertPactHonoured();
	});

	it("refuses a Pages build that errored on the published head", async () => {
		const world = githubWorld();
		await resolverFor().reconcile(request(), world.transport);
		world.finishBuild("errored");
		expect(
			reasonOf(
				await refusal(resolverFor().reconcile(request(), world.transport)),
			),
		).toBe("github-pages-build-errored");
		world.assertPactHonoured();
	});

	it("refuses other products as RESOLVER_PRODUCT_UNSUPPORTED", async () => {
		const raw = request();
		const world = githubWorld();
		const error = await refusal(
			resolverFor().reconcile(
				{ ...raw, ref: { ...raw.ref, productId: "github.release/v1" } },
				world.transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		world.assertPactHonoured();
	});

	it("refuses undeclared desired keys, an unknown mode, a mismatched physical id and missing builds", async () => {
		const world = githubWorld();
		for (const raw of [
			request({ cname: "docs.example.com" }),
			request({ publishMode: "ftp" }),
			request({ path: "/site" }),
			request({ branch: "../main" }),
			request({}, "someone/else"),
			request({ artifactDigest: digestOf(new Uint8Array([1])) }),
		])
			await expect(
				resolverFor().reconcile(raw, world.transport),
			).rejects.toBeInstanceOf(ResolverError);
		expect(world.requests).toHaveLength(0);
		world.assertPactHonoured();
	});
});

describe("pages-deployment mode", () => {
	const FOREIGN = "f".repeat(40);
	const deployment = (overrides = {}, physicalId?: string) =>
		request(
			{
				publishMode: "pages-deployment",
				branch: undefined,
				path: undefined,
				artifactDigest: SITE_DEPLOY.digest,
				actionsArtifactId: 42,
				actionsArtifactDigest: ARTIFACT_DIGEST,
				...overrides,
			},
			physicalId,
		);
	const withOidc = { resolveDeploymentOidcToken: async () => OIDC };
	const workflowWorld = () => {
		return githubWorld({ buildType: "workflow" });
	};

	it("deploys the verified Actions artifact with the build tree id as the build version, then converges once GitHub shows it live", async () => {
		const world = workflowWorld();
		const resolver = resolverFor(withOidc);
		const created = parsed(
			await resolver.reconcile(deployment(), world.transport),
		);
		const tree = await treeOf(SITE_DEPLOY);
		expect(created.action).toBe("create");
		expect(created.outputs).toMatchObject({
			pagesBuildVersion: tree,
			pagesDeploymentId: tree,
			pagesDeploymentStatus: "deployment_queued",
			pagesLiveBuildVersion: null,
			ready: false,
		});
		const body = world.requests.find((entry) =>
			entry.url.endsWith("/pages/deployments"),
		)?.body;
		expect(JSON.parse(body ?? "{}")).toMatchObject({
			artifact_id: 42,
			pages_build_version: tree,
		});
		// No recorded outputs: the deployment of this tree is found on GitHub
		// by its build version and observed, not deployed again.
		const pending = parsed(
			await resolver.reconcile(deployment({}, PHYSICAL), world.transport),
		);
		expect(pending.action).toBe("noop");
		expect(pending.outputs).toMatchObject({
			ready: false,
			lifecycleStatus: "building",
		});
		expect(world.deployments).toHaveLength(1);
		world.setDeploymentStatus(tree, "succeed");
		const writes = world.mutations().length;
		const steady = parsed(
			await resolver.reconcile(deployment({}, PHYSICAL), world.transport),
		);
		expect(steady.action).toBe("noop");
		expect(steady.outputs).toMatchObject({
			ready: true,
			pagesDeploymentId: tree,
			pagesLiveBuildVersion: tree,
			lifecycleStatus: "ready",
		});
		const observed = parsed(
			await resolver.read?.(deployment({}, PHYSICAL), world.transport),
		);
		expect(observed.outputs.ready).toBe(true);
		expect(world.mutations().length).toBe(writes);
		expect(world.deployments).toHaveLength(1);
		world.assertPactHonoured();
	});

	it("reads the status of the Pages deployment its POST returned, not of the build version", async () => {
		const world = githubWorld({
			buildType: "workflow",
			deploymentIds: "minted",
		});
		const minted = "9001";
		const created = parsed(
			await resolverFor(withOidc).reconcile(deployment(), world.transport),
		);
		const statusReads = world.requests.filter(
			(sent) =>
				sent.method === "GET" &&
				new URL(sent.url).pathname.endsWith(`/pages/deployments/${minted}`),
		);
		expect(statusReads).toHaveLength(1);
		expect(created.outputs).toMatchObject({
			pagesDeploymentId: minted,
			pagesDeploymentStatus: "deployment_queued",
		});
		world.assertPactHonoured();
	});

	it("is not converged once another deployment goes live, and redeploys the build", async () => {
		const world = workflowWorld();
		const resolver = resolverFor(withOidc);
		const tree = await treeOf(SITE_DEPLOY);
		await resolver.reconcile(deployment(), world.transport);
		world.setDeploymentStatus(tree, "succeed");
		world.foreignDeployment(FOREIGN);
		const observed = parsed(
			await resolver.read?.(deployment({}, PHYSICAL), world.transport),
		);
		expect(observed.outputs).toMatchObject({
			ready: false,
			pagesDeploymentStatus: "succeed",
			pagesLiveBuildVersion: FOREIGN,
		});
		const redeployed = parsed(
			await resolver.reconcile(deployment({}, PHYSICAL), world.transport),
		);
		expect(redeployed.action).toBe("update");
		expect(redeployed.outputs.ready).toBe(false);
		expect(world.deployments.map((entry) => entry.version)).toEqual([
			tree,
			FOREIGN,
			tree,
		]);
		world.setDeploymentStatus(tree, "succeed");
		const converged = parsed(
			await resolver.reconcile(deployment({}, PHYSICAL), world.transport),
		);
		expect(converged.outputs).toMatchObject({
			ready: true,
			pagesLiveBuildVersion: tree,
		});
		world.assertPactHonoured();
	});

	it("reports the status of a new deployment as unknown when GitHub does not show it", async () => {
		const world = workflowWorld();
		// The lookup by build version before deploying, and the read after.
		world.faults.hideDeploymentStatusReads = 2;
		const created = parsed(
			await resolverFor(withOidc).reconcile(deployment(), world.transport),
		);
		expect(created.action).toBe("create");
		expect(created.outputs).toMatchObject({
			pagesDeploymentStatus: null,
			ready: false,
		});
		world.assertPactHonoured();
	});

	it("redeploys after a retryable failure and refuses a content failure", async () => {
		const world = workflowWorld();
		const resolver = resolverFor(withOidc);
		const tree = await treeOf(SITE_DEPLOY);
		await resolver.reconcile(deployment(), world.transport);
		world.setDeploymentStatus(tree, "deployment_lost");
		const again = parsed(
			await resolver.reconcile(deployment({}, PHYSICAL), world.transport),
		);
		expect(again.action).toBe("update");
		expect(world.deployments).toHaveLength(2);
		world.setDeploymentStatus(tree, "deployment_content_failed");
		const error = await refusal(
			resolver.reconcile(deployment({}, PHYSICAL), world.transport),
		);
		expect(reasonOf(error)).toBe("github-pages-deployment-failed");
		world.assertPactHonoured();
	});

	it("refuses with artifact-unavailable when no artifact is declared, it expired, its digest differs, the build does not bind it or no OIDC token is bound", async () => {
		const world = workflowWorld();
		const cases: [ResourceResolver, ReturnType<typeof deployment>][] = [
			[
				resolverFor(withOidc),
				deployment({
					actionsArtifactId: undefined,
					actionsArtifactDigest: undefined,
				}),
			],
			[resolverFor(withOidc), deployment({ actionsArtifactId: 43 })],
			[
				resolverFor(withOidc),
				deployment({ actionsArtifactDigest: `sha256:${"b".repeat(64)}` }),
			],
			[resolverFor(withOidc), deployment({ artifactDigest: SITE_V1.digest })],
			[resolverFor(), deployment()],
		];
		for (const [resolver, raw] of cases)
			expect(
				reasonOf(await refusal(resolver.reconcile(raw, world.transport))),
			).toBe("github-pages-artifact-unavailable");
		expect(world.deployments).toHaveLength(0);
		world.assertPactHonoured();
	});
});

describe("read and delete", () => {
	it("reads undefined when Pages is disabled and the observed state otherwise", async () => {
		const disabled = githubWorld({ pages: false });
		expect(
			await resolverFor().read?.(request(), disabled.transport),
		).toBeUndefined();
		const world = githubWorld();
		await resolverFor().reconcile(request(), world.transport);
		const writes = world.mutations().length;
		const observed = parsed(
			await resolverFor().read?.(request({}, PHYSICAL), world.transport),
		);
		expect(observed.action).toBe("noop");
		expect(observed.outputs.contentMatches).toBe(true);
		expect(world.mutations().length).toBe(writes);
		disabled.assertPactHonoured();
		world.assertPactHonoured();
	});

	it("unpublishes the site on delete and confirms it by observation; retain touches nothing", async () => {
		const world = githubWorld();
		await resolverFor().reconcile(request(), world.transport);
		const mark = world.requests.length;
		await resolverFor().delete(
			request({ onDelete: "retain" }),
			world.transport,
		);
		expect(world.requests.length).toBe(mark);
		await resolverFor().delete(request(), world.transport);
		expect(world.pages()).toBeUndefined();
		// Deleting again is a no-op: the site is already absent.
		await resolverFor().delete(request(), world.transport);
		expect(
			world.mutations().filter((entry) => entry.method === "DELETE"),
		).toHaveLength(1);
		// The branch content is history, not destroyed.
		expect(world.publishedTree()).toBe(await treeOf(SITE_V1));
		world.assertPactHonoured();
	});
});

describe("credential law (I9) and transport guard", () => {
	it("never puts the token or OIDC token in an outcome, an error or a request URL", async () => {
		const world = githubWorld();
		const seen: string[] = [];
		const outcome = await resolverFor().reconcile(request(), world.transport);
		seen.push(JSON.stringify(outcome));
		world.faults.racingWriter = true;
		seen.push(
			(
				await refusal(
					resolverFor().reconcile(
						request({ artifactDigest: SITE_V2.digest }),
						world.transport,
					),
				)
			).message,
		);
		seen.push(
			(
				await refusal(
					resolverFor({
						resolveCredential: async () => "ghp_revoked",
					}).reconcile(request(), world.transport),
				)
			).message,
		);
		const deploymentWorld = githubWorld({ buildType: "workflow" });
		seen.push(
			(
				await refusal(
					resolverFor({
						resolveDeploymentOidcToken: async () => OIDC,
					}).reconcile(
						request({
							publishMode: "pages-deployment",
							branch: undefined,
							path: undefined,
							actionsArtifactId: 9,
							actionsArtifactDigest: `sha256:${"c".repeat(64)}`,
						}),
						deploymentWorld.transport,
					),
				)
			).message,
		);
		for (const text of [...seen, ...world.requests.map((entry) => entry.url)]) {
			expect(text).not.toContain(TOKEN);
			expect(text).not.toContain(OIDC);
		}
		world.assertPactHonoured();
		deploymentWorld.assertPactHonoured();
	});

	it("pins the guard to the bound API host and its /repos/ subtree", () => {
		expect(parseGithubApiBinding({ kind: "github.com" }).policy).toMatchObject({
			allowedHosts: ["api.github.com"],
			allowedPathPrefixes: ["/repos/"],
		});
		expect(
			parseGithubApiBinding({
				kind: "ghes",
				origin: "https://ghe.example.com:8443",
			}),
		).toMatchObject({
			base: "https://ghe.example.com:8443/api/v3",
			policy: {
				allowedPathPrefixes: ["/api/v3/repos/"],
				allowedPorts: ["8443"],
			},
		});
		for (const origin of [
			"http://ghe.example.com",
			"https://user:pw@ghe.example.com",
			"https://ghe.example.com/api",
		])
			expect(() => parseGithubApiBinding({ kind: "ghes", origin })).toThrow(
				ResolverError,
			);
	});

	it("refuses a transport answer from a host the guard does not allow", async () => {
		const resolver = resolverFor({
			api: { kind: "ghes", origin: "https://ghe.example.com" },
		});
		// The world serves api.github.com only; the guard keeps every request on ghe.example.com.
		const world = githubWorld();
		await expect(
			resolver.reconcile(request(), world.transport),
		).rejects.toThrow();
		for (const entry of world.requests)
			expect(new URL(entry.url).host).toBe("ghe.example.com");
		world.assertPactHonoured();
	});
});
