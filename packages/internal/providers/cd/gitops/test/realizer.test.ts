import { create } from "@bufbuild/protobuf";
import {
	type CampId,
	type RealizeInput,
	type ReconcilerId,
	ReconcileStatus,
	SetRecordSchema,
} from "@hobo/cd-core";
import { describe, expect, it } from "vitest";
import {
	createGitopsPublisher,
	createPublisherRealizer,
	type GitopsPublisherOptions,
} from "../src/index.js";
import {
	config,
	credentials,
	ctx,
	fakeGitHub,
	json,
	publishInput,
	set,
} from "./fixtures.js";

function realizeInput(desired = set): RealizeInput {
	return {
		campId: desired.campId as CampId,
		desired,
		resolved: publishInput().resolved,
		reconcilerId: "publisher:test" as ReconcilerId,
		fence: 1n as RealizeInput["fence"],
		signal: publishInput().signal,
	};
}

function world(options: Partial<GitopsPublisherOptions> = {}) {
	const git = fakeGitHub();
	let applied = "0ld0000";
	let health = "Healthy";
	const publisher = createGitopsPublisher({
		config: config(),
		http: async (request) =>
			new URL(request.url).hostname === "argocd.example"
				? json(200, {
						status: {
							sync: { status: "Synced", revision: applied },
							health: { status: health },
						},
					})
				: git.http(request),
		credentials: credentials(),
		...options,
	});
	return {
		git,
		sync: (state = "Healthy") => {
			applied = git.head();
			health = state;
		},
		realizer: () =>
			createPublisherRealizer({
				publisherFor: () => publisher,
			}),
	};
}

const codes = ({ reasons }: { reasons: readonly { code: string }[] }) =>
	reasons.map(({ code }) => code);

describe("publisher realizer", () => {
	it("waits for a Set nobody published, publishes it once and converges on the published revision", async () => {
		const { git, sync, realizer } = world();
		const port = realizer();
		const before = await port.observe(realizeInput(), ctx);
		expect(before.status).toBe(ReconcileStatus.CONVERGING);
		expect(codes(before)).toEqual(["gitops-set-not-published"]);
		expect(git.commitCount()).toBe(0);

		const published = await port.converge(realizeInput(), ctx);
		expect(published.status).toBe(ReconcileStatus.CONVERGING);
		expect(codes(published)).toEqual(["gitops-engine-not-converged"]);
		sync();
		await port.converge(realizeInput(), ctx);
		expect(git.commitCount()).toBe(1);
		const done = await port.observe(realizeInput(), ctx);
		expect(done.status).toBe(ReconcileStatus.CONVERGED);
		expect(done.resources[0]?.outputsHash).toBe(git.head());
	});

	it("finds the published revision again after a restart and when another Camp moves the branch", async () => {
		const { git, sync, realizer } = world();
		const port = realizer();
		await port.converge(realizeInput(), ctx);
		await port.converge(
			realizeInput(create(SetRecordSchema, { ...set, campId: "staging" })),
			ctx,
		);
		expect(git.commitCount()).toBe(2);
		sync();
		for (const observer of [port, realizer()]) {
			const done = await observer.observe(realizeInput(), ctx);
			expect(done.status).toBe(ReconcileStatus.CONVERGED);
			expect(done.resources[0]?.outputsHash).toBe(git.head());
		}
		expect(git.commitCount()).toBe(2);
	});

	it("reports drift when Git loses a published Set, and publishes it again", async () => {
		const { git, sync, realizer } = world();
		const port = realizer();
		await port.converge(realizeInput(), ctx);
		git.push((files) => files.clear());
		sync();
		const drifted = await port.observe(realizeInput(), ctx);
		expect(drifted.status).toBe(ReconcileStatus.DRIFTED);
		expect(drifted.resources).toMatchObject([
			{ resource: "hobo-prod", driftKind: "modified" },
		]);
		await port.converge(realizeInput(), ctx);
		sync();
		expect((await port.observe(realizeInput(), ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
	});

	it("blocks when the engine reports the published revision degraded", async () => {
		const { sync, realizer } = world();
		const port = realizer();
		await port.converge(realizeInput(), ctx);
		sync("Degraded");
		const observed = await port.observe(realizeInput(), ctx);
		expect(observed.status).toBe(ReconcileStatus.BLOCKED);
		expect(codes(observed)).toEqual(["gitops-engine-degraded"]);
	});

	it("blocks on a missing credential, and retries a store or host that does not answer", async () => {
		const missing = world({ credentials: credentials({}) }).realizer();
		const limited = world({
			http: async () => json(403, {}, { "X-RateLimit-Remaining": "0" }),
		}).realizer();
		const secondary = world({
			http: async () =>
				json(403, { message: "You have exceeded a secondary rate limit." }),
		}).realizer();
		const silent = world({
			credentials: {
				async resolve() {
					throw new Error("resolver detail");
				},
			},
		}).realizer();
		const outage = world({
			http: async () => {
				throw new Error("ECONNREFUSED");
			},
		}).realizer();
		for (const step of ["observe", "converge"] as const)
			for (const [port, status, code] of [
				[missing, ReconcileStatus.BLOCKED, "gitops-credential-missing"],
				[silent, ReconcileStatus.CONVERGING, "gitops-credential-unavailable"],
				[outage, ReconcileStatus.CONVERGING, "gitops-host-unavailable"],
				[limited, ReconcileStatus.CONVERGING, "gitops-host-unavailable"],
				[secondary, ReconcileStatus.CONVERGING, "gitops-host-unavailable"],
			] as const) {
				const observed = await port[step](realizeInput(), ctx);
				expect(observed.status).toBe(status);
				expect(codes(observed)).toEqual([code]);
				expect(JSON.stringify(observed)).not.toContain("resolver detail");
			}
	});

	it("keeps the last observed resources when a later publish fails", async () => {
		let down = false;
		const base = world();
		const { realizer } = world({
			http: async (request) => {
				if (down) throw new Error("ECONNREFUSED");
				return new URL(request.url).hostname === "argocd.example"
					? json(404, {})
					: base.git.http(request);
			},
		});
		const port = realizer();
		const { resources } = await port.converge(realizeInput(), ctx);
		expect(resources).toHaveLength(1);
		down = true;
		expect((await port.converge(realizeInput(), ctx)).resources).toEqual(
			resources,
		);
	});

	it("follows the branch after a pull request merged and another Camp's commit landed", async () => {
		const { git, sync, realizer } = world();
		await realizer().converge(realizeInput(), ctx);
		const merged = git.head();
		const pull = {
			number: 1,
			html_url: "https://github.com/acme/deploy/pull/1",
			merged: true,
			merge_commit_sha: merged,
		};
		const proposing = world({
			pullRequests: { branchPrefix: "hobo/promote" },
			http: async (request) => {
				const { hostname, pathname } = new URL(request.url);
				if (hostname === "argocd.example")
					return json(200, {
						status: {
							sync: { status: "Synced", revision: git.head() },
							health: { status: "Healthy" },
						},
					});
				if (pathname.endsWith("/pulls")) return json(200, [pull]);
				if (pathname.endsWith("/pulls/1")) return json(200, pull);
				return git.http(request);
			},
		}).realizer();
		sync();
		const first = await proposing.observe(realizeInput(), ctx);
		expect(first.status).toBe(ReconcileStatus.CONVERGED);
		git.push((files) => files.set("other", "camp"));
		expect(git.head()).not.toBe(merged);
		const later = await proposing.observe(realizeInput(), ctx);
		expect(later.status).toBe(ReconcileStatus.CONVERGED);
		expect(later.resources[0]?.outputsHash).toBe(git.head());
	});

	it.each([
		[false, 200, 1, ReconcileStatus.CONVERGING],
		[false, 400, 1, ReconcileStatus.CONVERGING],
		[false, 503, 1, ReconcileStatus.CONVERGING],
		[false, 403, 1, ReconcileStatus.BLOCKED],
		[true, 200, 0, ReconcileStatus.CONVERGING],
	])(
		"with autoSync %s and a sync answer of %i, asks %i times on converge and never on observe",
		async (autoSync, answer, asked, status) => {
			const syncs: string[] = [];
			const base = world();
			const { realizer } = world({
				config: Object.assign(config(), { autoSync }),
				triggerSync: true,
				http: async (request) => {
					const url = new URL(request.url);
					if (url.hostname !== "argocd.example") return base.git.http(request);
					if (request.method === "POST") {
						syncs.push(url.pathname);
						return json(answer, {});
					}
					return json(200, {
						status: { sync: { status: "OutOfSync", revision: "0ld0000" } },
					});
				},
			});
			const port = realizer();
			expect((await port.converge(realizeInput(), ctx)).status).toBe(status);
			await port.observe(realizeInput(), ctx);
			expect(syncs).toHaveLength(asked);
		},
	);

	it("blocks a Camp that has no publisher", async () => {
		const port = createPublisherRealizer({
			publisherFor: () => undefined,
		});
		const observed = await port.observe(realizeInput(), ctx);
		expect(observed.status).toBe(ReconcileStatus.BLOCKED);
		expect(codes(observed)).toEqual(["gitops-publisher-unknown"]);
	});
});
