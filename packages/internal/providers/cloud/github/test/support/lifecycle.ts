import {
	type HttpTransport,
	parseResolveRequest,
	type ResolveOutcome,
	type TransportRequest,
	type TransportResponse,
} from "@hobo/core";
import {
	GITHUB_PAGES_SITE_PRODUCT_ID,
	type GithubPagesResolverOptions,
	githubResolverRegistry,
} from "../../src/index.js";
import {
	ARTIFACT_DIGEST,
	githubWorld,
	memoryStore,
	OIDC,
	options,
	PHYSICAL,
	RELEASE_COMMIT_MESSAGE,
	RELEASE_SITE,
	request,
	SITE_DEPLOY,
	SITE_V1,
	SITE_V2,
} from "./world.js";

export interface Exchange {
	readonly request: TransportRequest;
	readonly response: TransportResponse;
}

export async function recordLifecycle(): Promise<Exchange[]> {
	const seen: Exchange[] = [];
	const worlds = new Set<ReturnType<typeof githubWorld>>();
	const record = (world: ReturnType<typeof githubWorld>): HttpTransport => {
		worlds.add(world);
		return async (entry) => {
			const response = await world.transport(entry);
			seen.push({ request: entry, response });
			return response;
		};
	};
	const store = memoryStore(
		...SITE_V1.blobs,
		...SITE_V2.blobs,
		...SITE_DEPLOY.blobs,
		...RELEASE_SITE.blobs,
	);
	const resolver = (overrides: Partial<GithubPagesResolverOptions> = {}) => {
		const found = githubResolverRegistry(options(store, overrides)).get(
			GITHUB_PAGES_SITE_PRODUCT_ID,
		);
		if (!found) throw new Error("GitHub Pages resolver is not registered");
		return found;
	};

	const branch = githubWorld();
	branch.faults.autoBuild = false;
	await resolver().reconcile(request(), record(branch));
	await resolver().reconcile(request(), record(branch));
	branch.finishBuild();
	branch.faults.dropReply = "/git/blobs";
	await resolver().reconcile(
		request({ artifactDigest: SITE_V2.digest }),
		record(branch),
	);
	await resolver().delete(request(), record(branch));

	const release = githubWorld();
	await resolver().reconcile(
		request({
			artifactDigest: RELEASE_SITE.digest,
			commitMessage: RELEASE_COMMIT_MESSAGE,
		}),
		record(release),
	);
	release.finishBuild();
	await resolver().reconcile(
		request({
			artifactDigest: RELEASE_SITE.digest,
			commitMessage: RELEASE_COMMIT_MESSAGE,
		}),
		record(release),
	);

	const docs = githubWorld({ sourceBranch: "main", sourcePath: "/docs" });
	await resolver().reconcile(
		request({ branch: "main", path: "/docs" }),
		record(docs),
	);
	await resolver().reconcile(
		request({ branch: "main", path: "/docs", artifactDigest: SITE_V2.digest }),
		record(docs),
	);

	const deployment = githubWorld({ buildType: "workflow" });
	const deploymentDesired = {
		publishMode: "pages-deployment",
		branch: undefined,
		path: undefined,
		artifactDigest: SITE_DEPLOY.digest,
		actionsArtifactId: 42,
		actionsArtifactDigest: ARTIFACT_DIGEST,
	};
	const deploymentRequest = request(deploymentDesired);
	const deployer = resolver({ resolveDeploymentOidcToken: async () => OIDC });
	const created = await deployer.reconcile(
		deploymentRequest,
		record(deployment),
	);
	deployment.setDeploymentStatus(created.outputs.pagesBuildVersion, "succeed");
	await deployer.reconcile(
		request(deploymentDesired, PHYSICAL),
		record(deployment),
	);
	const minted = githubWorld({
		buildType: "workflow",
		deploymentIds: "minted",
	});
	await deployer.reconcile(deploymentRequest, record(minted));

	const refused = async (run: () => Promise<ResolveOutcome>) => {
		try {
			await run();
		} catch {
			return;
		}
		throw new Error("lifecycle: expected a refusal");
	};
	const shared = githubWorld({ sourceBranch: "main", sourcePath: "/docs" });
	const besideCustomer = request({ branch: "main", path: "/docs" });
	shared.foreignBranch("main", "Customer's own commit");
	await resolver().reconcile(
		parseResolveRequest({
			...besideCustomer,
			ref: { ...besideCustomer.ref },
			imports: [`${PHYSICAL}#main`],
		}),
		record(shared),
	);
	for (const message of ["Customer edits docs", "Customer replaces docs"]) {
		shared.foreignBranch("main", message);
		await refused(() => resolver().reconcile(besideCustomer, record(shared)));
	}
	const revoked = githubWorld();
	await refused(() =>
		resolver({ resolveCredential: async () => "ghp_revoked" }).reconcile(
			request(),
			record(revoked),
		),
	);
	const invisible = githubWorld({ visible: false });
	await refused(() => resolver().reconcile(request(), record(invisible)));
	const limited = githubWorld();
	limited.faults.rateLimitOnce = true;
	await refused(() => resolver().reconcile(request(), record(limited)));
	const throttled = githubWorld();
	throttled.faults.secondaryRateLimitOnce = true;
	await refused(() => resolver().reconcile(request(), record(throttled)));
	const readOnly = githubWorld({ writable: false });
	await refused(() => resolver().reconcile(request(), record(readOnly)));
	const lost = githubWorld();
	lost.faults.lostBefore = "/git/blobs";
	await refused(() =>
		resolver().reconcile(
			request({
				artifactDigest: RELEASE_SITE.digest,
				commitMessage: RELEASE_COMMIT_MESSAGE,
			}),
			record(lost),
		),
	);
	const unprocessable = githubWorld();
	unprocessable.faults.status = { prefix: "/git/blobs", status: 422 };
	await refused(() =>
		resolver().reconcile(
			request({
				artifactDigest: RELEASE_SITE.digest,
				commitMessage: RELEASE_COMMIT_MESSAGE,
			}),
			record(unprocessable),
		),
	);
	const raced = githubWorld();
	worlds.add(raced);
	await resolver().reconcile(request(), raced.transport);
	raced.faults.racingWriter = true;
	await refused(() =>
		resolver().reconcile(
			request({ artifactDigest: SITE_V2.digest }),
			record(raced),
		),
	);
	for (const world of worlds) world.assertPactHonoured();
	return seen;
}
