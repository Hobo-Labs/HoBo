import { create, toJson } from "@bufbuild/protobuf";
import {
	type CredentialResolver,
	ReconcileStatus,
	SetRecordSchema,
} from "@hobo/cd-core";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	GitHost,
	GitopsEngine,
	GitopsPublisherRecordSchema,
} from "../src/_generated/gitops_pb.js";
import { parsePublisherConfig } from "../src/config.js";
import {
	argoVerdict,
	observeArgoApplicationsBySelector,
	triggerArgoSync,
} from "../src/engines/index.js";
import {
	createBitbucketClient,
	createGiteaClient,
	createGitHubClient,
	createGitLabClient,
} from "../src/hosts/index.js";
import { createGitopsPublisher } from "../src/publisher.js";
import {
	applyJsonPathUpdate,
	applyKustomizeImageUpdate,
	applyManifestUpdateStep,
	applyYamlScalarUpdate,
} from "../src/updaters.js";
import { asResolved, ctx } from "./fixtures.js";
import {
	loadGitopsPact,
	pullRequestWorld,
	sentBodies,
	verifyWorldsHonouredPacts,
} from "./support/pull-request-world.js";

function makeConfig(
	engine: GitopsEngine,
	host: GitHost,
	apiBaseUrl: string,
	engineApiBaseUrl = "https://argocd.example.test",
) {
	return parsePublisherConfig(
		toJson(
			GitopsPublisherRecordSchema,
			create(GitopsPublisherRecordSchema, {
				schemaVersion: "hobo.cd-gitops.publisher/v1",
				name: engine === GitopsEngine.ARGO_CD ? "argo-cd" : "flux",
				engine,
				repository: {
					host,
					apiBaseUrl,
					cloneUrl: "https://git.example.test/acme/gitops.git",
					repository: "acme/gitops",
					branch: "main",
					pathPrefix: "clusters/hobo",
					credentialRef: "owner://GIT_TOKEN",
				},
				endpoint: {
					apiBaseUrl: engineApiBaseUrl,
					credentialRef: "owner://ENGINE_TOKEN",
					namespace: engine === GitopsEngine.ARGO_CD ? "argocd" : "flux-system",
					project: "default",
					destinationServer: "https://kubernetes.default.svc",
					destinationNamespace: "checkout",
					sourceRef: "hobo",
				},
				autoSync: true,
				prune: true,
				interval: "1m",
			}),
		),
	);
}

const staticCredentials: CredentialResolver = {
	resolve: async (_ref, scope) => ({
		token: scope === "cd.gitops.git" ? "git-tok-test" : "engine-tok-test",
	}),
};

const hostWorlds: PactWorld[] = [];

function hostWorld(name: string, lifecycle?: PactLifecycle): PactWorld {
	const world = pactBackedTransport(
		loadGitopsPact(name),
		lifecycle === undefined ? {} : { lifecycle },
	);
	hostWorlds.push(world);
	return world;
}

afterEach(verifyWorldsHonouredPacts);

afterEach(() => {
	for (const world of hostWorlds.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

describe("Git host pull-request lifecycle across GitHub, GitLab, Gitea, and Bitbucket", () => {
	it("creates branches, opens, inspects, and merges PRs on GitHub", async () => {
		const world = hostWorld("cd_gitops_pr_github");
		const cfg = makeConfig(
			GitopsEngine.ARGO_CD,
			GitHost.GITHUB,
			"https://api.github.com",
		);
		const client = createGitHubClient(
			cfg.repository,
			world.transport,
			async () => "gh-tok",
		);
		await client.createBranch({
			name: "hobo/promote/prod/run-1",
			fromSha: "sha-base-1",
		});
		const opened = await client.openPullRequest({
			headBranch: "hobo/promote/prod/run-1",
			title: "Promote v1",
			body: "Body",
		});
		expect(opened).toEqual({
			id: "42",
			url: "https://github.com/acme/gitops/pull/42",
			state: "open",
			headBranch: "hobo/promote/prod/run-1",
			baseBranch: "main",
		});
		const merged = await client.mergePullRequest({
			prId: "42",
			method: "merge",
		});
		expect(merged).toEqual({
			merged: true,
			mergeCommitSha: "sha-merged-gh-42",
		});
		const observed = await client.getPullRequest("42");
		expect(observed.state).toBe("merged");
		expect(observed.mergeCommitSha).toBe("sha-merged-gh-42");
		expect(await client.findPullRequest("hobo/promote/prod/run-1")).toEqual(
			observed,
		);
		expect(
			await client.findPullRequest("hobo/promote/prod/none"),
		).toBeUndefined();
		expect(world.calls).toHaveLength(7);
	});

	it("reports a GitHub call that carries another token as a fidelity violation", async () => {
		const world = pactBackedTransport(loadGitopsPact("cd_gitops_pr_github"));
		const cfg = makeConfig(
			GitopsEngine.ARGO_CD,
			GitHost.GITHUB,
			"https://api.github.com",
		);
		const client = createGitHubClient(
			cfg.repository,
			world.transport,
			async () => "other-tok",
		);
		await client.getPullRequest("42");
		expect(world.fidelityViolations()).toEqual([
			expect.objectContaining({
				kind: "header-mismatch",
				method: "GET",
				path: "/repos/acme/gitops/pulls/42",
			}),
		]);
	});

	it("supports branch creation and merge requests on GitLab", async () => {
		const world = hostWorld("cd_gitops_pr_gitlab");
		const cfg = makeConfig(
			GitopsEngine.ARGO_CD,
			GitHost.GITLAB,
			"https://gitlab.example.test/api/v4",
		);
		const client = createGitLabClient(
			cfg.repository,
			world.transport,
			async () => "gl-tok",
		);
		await client.createBranch({
			name: "hobo/promote/prod/run-2",
			fromSha: "sha-base-2",
		});
		const opened = await client.openPullRequest({
			headBranch: "hobo/promote/prod/run-2",
			title: "Promote v2",
			body: "Body",
		});
		expect(opened.id).toBe("17");
		expect(opened.state).toBe("open");
		const merged = await client.mergePullRequest({ prId: "17" });
		expect(merged).toEqual({
			merged: true,
			mergeCommitSha: "sha-merged-gl-17",
		});
		const observed = await client.getPullRequest("17");
		expect(observed.state).toBe("merged");
		expect(observed.mergeCommitSha).toBe("sha-merged-gl-17");
		expect(await client.findPullRequest("hobo/promote/prod/run-2")).toEqual(
			observed,
		);
		const fastForward = await client.findPullRequest("hobo/promote/prod/run-6");
		expect(fastForward?.mergeCommitSha).toBe("sha-head-gl-19");
	});

	it("supports branch creation and pull requests on Gitea/Forgejo", async () => {
		const world = hostWorld("cd_gitops_pr_gitea");
		const cfg = makeConfig(
			GitopsEngine.ARGO_CD,
			GitHost.GITEA,
			"https://gitea.example.test/api/v1",
		);
		const client = createGiteaClient(
			cfg.repository,
			world.transport,
			async () => "gt-tok",
		);
		await client.createBranch({
			name: "hobo/promote/prod/run-3",
			fromSha: "sha-base-3",
		});
		const opened = await client.openPullRequest({
			headBranch: "hobo/promote/prod/run-3",
			title: "Promote v3",
			body: "Body",
		});
		expect(opened.id).toBe("9");
		const merged = await client.mergePullRequest({ prId: "9" });
		expect(merged).toEqual({
			merged: true,
			mergeCommitSha: "sha-merged-gt-9",
		});
		const found = await client.findPullRequest("hobo/promote/prod/run-3");
		expect(found).toMatchObject({
			id: "9",
			state: "merged",
			mergeCommitSha: "sha-merged-gt-9",
		});
		expect(
			await client.findPullRequest("hobo/promote/prod/none"),
		).toBeUndefined();
	});

	it("supports branch creation and pull requests on Bitbucket Cloud", async () => {
		const world = hostWorld("cd_gitops_pr_bitbucket");
		const cfg = makeConfig(
			GitopsEngine.ARGO_CD,
			GitHost.BITBUCKET,
			"https://api.bitbucket.org/2.0",
		);
		const client = createBitbucketClient(
			cfg.repository,
			world.transport,
			async () => "bb-tok",
		);
		await client.createBranch({
			name: "hobo/promote/prod/run-4",
			fromSha: "sha-base-4",
		});
		const opened = await client.openPullRequest({
			headBranch: "hobo/promote/prod/run-4",
			title: "Promote v4",
			body: "Body",
		});
		expect(opened.id).toBe("88");
		expect(opened.state).toBe("open");
		const merged = await client.mergePullRequest({ prId: "88" });
		expect(merged).toEqual({
			merged: true,
			mergeCommitSha: "sha-merged-bb-88",
		});
		const declined = await client.getPullRequest("89");
		expect(declined.state).toBe("closed");
		expect(await client.findPullRequest("hobo/promote/prod/run-4")).toEqual(
			declined,
		);
		expect(
			await client.findPullRequest("hobo/promote/prod/none"),
		).toBeUndefined();
	});

	it("sends Bitbucket commit file paths with a leading slash so they cannot clash with metadata fields", async () => {
		const world = hostWorld("cd_gitops_pr_bitbucket");
		const cfg = makeConfig(
			GitopsEngine.ARGO_CD,
			GitHost.BITBUCKET,
			"https://api.bitbucket.org/2.0",
		);
		const client = createBitbucketClient(
			cfg.repository,
			world.transport,
			async () => "bb-tok",
		);
		const commit = await client.commit({
			parent: "sha-parent",
			message: "Promote",
			branch: "hobo/promote/prod/run-5",
			changes: [
				{ path: "branch", content: "file-a", exists: false },
				{ path: "/apps/values.yaml", content: "file-b", exists: false },
			],
		});
		expect(commit).toBe("abc1234");
		const form = new URLSearchParams(String(world.calls[0]?.body ?? ""));
		expect(form.get("branch")).toBe("hobo/promote/prod/run-5");
		expect(form.get("/branch")).toBe("file-a");
		expect(form.get("/apps/values.yaml")).toBe("file-b");
		expect(form.has("//apps/values.yaml")).toBe(false);
	});
});

describe("deterministic typed manifest updaters", () => {
	it("updates nested JSON keys deterministically and rejects non-object roots", () => {
		const next = applyJsonPathUpdate(
			'{"b":1,"image":{"tag":"v1"}}\n',
			["image", "tag"],
			"v2",
		);
		expect(next).toBe('{\n  "b": 1,\n  "image": {\n    "tag": "v2"\n  }\n}\n');
		expect(() => applyJsonPathUpdate("[]", ["image"], "v2")).toThrow(
			/root must be a JSON object/,
		);
	});

	it("updates nested YAML scalars in place, inserts missing keys, and blocks newline injection", () => {
		const initial = [
			"replicaCount: 2",
			"image:",
			"  repository: ghcr.io/acme/checkout",
			"  tag: v1.0.0",
			"",
		].join("\n");
		const updated = applyYamlScalarUpdate(initial, ["image", "tag"], "v1.1.0");
		expect(updated).toContain("  tag: v1.1.0\n");
		expect(updated).toContain("  repository: ghcr.io/acme/checkout\n");

		const inserted = applyYamlScalarUpdate(
			updated,
			["rollout", "canary"],
			true,
		);
		expect(inserted).toContain("rollout:\n  canary: true\n");

		expect(() =>
			applyYamlScalarUpdate(initial, ["image", "tag"], "v2\ninjected: true"),
		).toThrow(/must not contain newlines/);
	});

	it("quotes inserted keys that would change the document's structure", () => {
		const inserted = applyYamlScalarUpdate(
			"image:\n  tag: v1\n",
			["labels", "team: evil", "#note", "a\u2028b"],
			"x: y",
		);
		expect(inserted).toBe(
			'image:\n  tag: v1\nlabels:\n  "team: evil":\n    "#note":\n      "a\\u2028b": "x: y"\n',
		);
	});

	it.each([
		"5e12345",
		"1e10",
		"1E10",
		".5",
		"1.",
		"0x1F",
		"0o17",
		"017",
		".inf",
		"-.Inf",
		".NaN",
		"1_000",
		"1:20",
		"Yes",
		"OFF",
		"y",
		"N",
		"NULL",
		"~",
		"<<",
		"=",
		"-",
	])("quotes the YAML scalar %s so it stays a string", (value) => {
		const updated = applyYamlScalarUpdate(
			"image:\n  tag: old\n",
			["image", "tag"],
			value,
		);
		expect(updated).toContain(`  tag: ${JSON.stringify(value)}\n`);
	});

	it("updates existing and missing Kustomize images in YAML and JSON", () => {
		const yamlKustomization = [
			"apiVersion: kustomize.config.k8s.io/v1beta1",
			"kind: Kustomization",
			"images:",
			"  - name: ghcr.io/acme/checkout",
			"    newTag: v1.0.0",
			"",
		].join("\n");
		const updatedYaml = applyKustomizeImageUpdate(yamlKustomization, {
			imageName: "ghcr.io/acme/checkout",
			newTag: "v1.2.0",
			digest: "sha256:abc123",
		});
		expect(updatedYaml).toContain("    newTag: v1.2.0");
		expect(updatedYaml).toContain('    digest: "sha256:abc123"');

		const addedYaml = applyManifestUpdateStep(updatedYaml, {
			kind: "kustomize-image",
			path: "kustomization.yaml",
			imageName: "ghcr.io/acme/worker",
			newTag: "v2.0.0",
		});
		expect(addedYaml).toContain("  - name: ghcr.io/acme/worker");
		expect(addedYaml).toContain("    newTag: v2.0.0");

		const jsonUpdated = applyKustomizeImageUpdate(
			'{"kind":"Kustomization","images":[{"name":"ghcr.io/acme/api","newTag":"v1"}]}',
			{ imageName: "ghcr.io/acme/api", newTag: "v3" },
		);
		expect(JSON.parse(jsonUpdated)).toEqual({
			images: [{ name: "ghcr.io/acme/api", newTag: "v3" }],
			kind: "Kustomization",
		});
	});
});

describe("Argo CD OutOfSync diff, label selector multi-app observation, and sync trigger", () => {
	it("extracts outOfSyncCount and outOfSyncResources in argoVerdict", () => {
		const verdict = argoVerdict(
			{
				status: {
					sync: { status: "OutOfSync", revision: "sha-old" },
					health: { status: "Progressing" },
					resources: [
						{
							kind: "Deployment",
							namespace: "prod",
							name: "checkout",
							status: "OutOfSync",
						},
						{
							kind: "Service",
							namespace: "prod",
							name: "checkout",
							status: "Synced",
						},
					],
				},
			},
			"sha-new",
		);
		expect(verdict.state).toBe("converging");
		expect(verdict.outOfSyncCount).toBe(1);
		expect(verdict.outOfSyncResources).toEqual(["Deployment/prod/checkout"]);
		expect(verdict.reason?.message).toContain("Deployment/prod/checkout");
	});

	it("observes multiple Argo CD applications by label selector, triggers sync, and fails closed on empty match or degraded app", async () => {
		const cfg = makeConfig(
			GitopsEngine.ARGO_CD,
			GitHost.GITHUB,
			"https://api.github.com",
		);
		const selector = "app.kubernetes.io/part-of=checkout,env=prod";
		const listing = `GET /api/v1/applications?selector=${encodeURIComponent(selector)}&appNamespace=argocd`;
		const argoAt = (answer: string): PactWorld =>
			hostWorld("cd_gitops_argocd_selector", {
				initial: "listed",
				created: "listed",
				creates: [],
				answers: {
					listed: {
						[listing]: `list the checkout prod applications by selector: ${answer}`,
					},
				},
				transitions: {},
			});

		const empty = await observeArgoApplicationsBySelector(
			cfg,
			selector,
			"sha-rev-9",
			argoAt("none match").transport,
			async () => "argo-tok",
		);
		expect(empty.state).toBe("converging");
		expect(empty.reason?.code).toBe("gitops-engine-not-found");

		const convergingWorld = argoAt(
			"checkout-us converged, checkout-eu OutOfSync and Progressing",
		);
		const converging = await observeArgoApplicationsBySelector(
			cfg,
			selector,
			"sha-rev-9",
			convergingWorld.transport,
			async () => "argo-tok",
			{ triggerSync: true },
		);
		expect(
			convergingWorld.calls
				.filter((call) => call.method === "POST")
				.map((call) => call.path),
		).toEqual(["/api/v1/applications/checkout-eu/sync"]);
		expect(converging.state).toBe("converging");
		expect(converging.outOfSyncCount).toBe(1);
		expect(converging.outOfSyncResources).toEqual([
			"checkout-eu:Deployment/prod/checkout-eu",
		]);

		const converged = await observeArgoApplicationsBySelector(
			cfg,
			selector,
			"sha-rev-9",
			argoAt("both Synced and Healthy at sha-rev-9").transport,
			async () => "argo-tok",
		);
		expect(converged.state).toBe("converged");
		expect(converged.healthy).toBe(true);
		expect(converged.outOfSyncCount).toBe(0);

		const degradedWorld = argoAt("checkout-us Degraded");
		const degraded = await observeArgoApplicationsBySelector(
			cfg,
			selector,
			"sha-rev-9",
			degradedWorld.transport,
			async () => "argo-tok",
		);
		expect(degraded.state).toBe("blocked");

		const fluxCfg = makeConfig(
			GitopsEngine.FLUX,
			GitHost.GITHUB,
			"https://api.github.com",
			"https://k8s.example.test",
		);
		await expect(
			triggerArgoSync(
				fluxCfg,
				"app",
				"sha-1",
				degradedWorld.transport,
				async () => "tok",
			),
		).rejects.toThrow(/requires an Argo CD publisher config/);
	});
});

describe("publishing through a pull request", () => {
	const setOf = (setId: string, buildId: string) =>
		create(SetRecordSchema, {
			setId,
			campId: "camp-prod",
			buildId,
			contentHash: buildId,
		});
	const release = setOf("set-1", `sha256:${"b".repeat(64)}`);
	const previous = setOf("set-0", `sha256:${"a".repeat(64)}`);
	const signal = new AbortController().signal;
	const resolved = asResolved({});
	const publisherOn = (http: ReturnType<typeof pullRequestWorld>["http"]) =>
		createGitopsPublisher({
			config: makeConfig(
				GitopsEngine.ARGO_CD,
				GitHost.GITHUB,
				"https://api.github.com",
			),
			http,
			credentials: staticCredentials,
			pullRequests: { branchPrefix: "hobo/promote" },
			triggerSync: true,
			changesFor: (set) => ({
				updates: [
					{
						kind: "kustomize-image",
						path: "env/prod/kustomization.yaml",
						imageName: "ghcr.io/acme/checkout",
						newTag: set === release ? "v2.4.0" : "v0.9.0",
						digest: set.buildId,
					},
				],
			}),
			engineTarget: () => ({
				selector: "app.kubernetes.io/part-of=checkout,env=prod",
			}),
		});
	const opensOf = (world: ReturnType<typeof pullRequestWorld>) =>
		sentBodies(world.calls, "POST", "/repos/acme/gitops/pulls");

	it("converges only after the merge, at the merge commit, and rolls back with a second pull request", async () => {
		const world = pullRequestWorld("unpublished");
		const port = publisherOn(world.http);
		const input = { set: release, resolved, signal };
		expect(await port.published(input, ctx)).toEqual({ ok: true, value: {} });
		const published = await port.publish(input, ctx);
		expect(published).toEqual({
			ok: true,
			value: { revision: "sha-commit-1" },
		});
		expect(await port.publish(input, ctx)).toEqual(published);
		expect(await port.published(input, ctx)).toEqual(published);
		expect(opensOf(world)).toHaveLength(1);

		const observe = () =>
			port.observe({ set: release, revision: "sha-commit-1", signal }, ctx);
		const waiting = await observe();
		expect(waiting.status).toBe(ReconcileStatus.CONVERGING);
		expect(waiting.reasons[0]?.code).toBe("gitops-pull-request-open");

		world.enter("merged");
		const converged = await observe();
		expect(converged.status).toBe(ReconcileStatus.CONVERGED);
		expect(converged.resources[0]).toMatchObject({
			outputsHash: "sha-merge-2",
			healthy: true,
		});
		expect(await port.publish(input, ctx)).toEqual({
			ok: true,
			value: { revision: "sha-merge-2" },
		});

		const rolledBack = await port.publish(
			{ set: previous, resolved, signal },
			ctx,
		);
		expect(rolledBack).toEqual({
			ok: true,
			value: { revision: "sha-commit-3" },
		});
		expect(opensOf(world)).toHaveLength(2);
	});

	it("resumes from a branch that was pushed before its pull request opened", async () => {
		const world = pullRequestWorld("interrupted");
		const published = await publisherOn(world.http).publish(
			{ set: release, resolved, signal },
			ctx,
		);
		expect(published).toEqual({
			ok: true,
			value: { revision: "sha-commit-1" },
		});
		expect(opensOf(world)).toHaveLength(1);
		expect(
			sentBodies(world.calls, "POST", "/repos/acme/gitops/git/commits"),
		).toEqual([]);
	});

	it("blocks when the pull request is closed without merging", async () => {
		const world = pullRequestWorld("closed");
		const port = publisherOn(world.http);
		const observed = await port.observe(
			{ set: release, revision: "sha-commit-1", signal },
			ctx,
		);
		expect(observed.status).toBe(ReconcileStatus.BLOCKED);
		expect(observed.reasons[0]?.code).toBe("gitops-pull-request-closed");
		const again = await port.publish({ set: release, resolved, signal }, ctx);
		if (again.ok) throw new Error("expected refusal");
		expect(again.reasons[0]?.code).toBe("gitops-pull-request-closed");
		expect(
			await port.published({ set: release, resolved, signal }, ctx),
		).toEqual(again);
	});
});
