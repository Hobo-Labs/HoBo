import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	CampManagement,
	CD_DEFAULTS,
	PromotionState,
	ReconcileObservationRecordSchema,
	ReconcilerMode,
	ReconcileStatus,
} from "@hobo/cd-core";
import { k8sName } from "@hobo/cd-gitops";
import { repoPath } from "@hobo/repo-root";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactLifecycle, pactBackedTransport } from "@hobo/testing-core";
import type { HttpTransport } from "@hobo-labs/core";
import { describe, expect, it, onTestFinished } from "vitest";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { composeCdHost } from "../src/cd-host.js";
import {
	type CdRuntime,
	type CdRuntimeOptions,
	openCdRuntime,
} from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";

const CAMP = campIdOf("deploy", "prod");
const REVISION = "9f8e7d6c5b4a39281706f5e4d3c2b1a098f7e6d5";
const GIT_REF = "github-app://acme/deploy";
const ARGO_REF = "owner://ARGO_CD_TOKEN";
const HEAD = "GET /repos/acme/deploy/git/ref/heads/main";
const APPLICATION = `GET /api/v1/applications/${k8sName("hobo", CAMP)}?appNamespace=argocd`;
const TOKENS = new Map([
	[GIT_REF, "git-token"],
	[ARGO_REF, "argo-token"],
]);

function pact(name: string) {
	const recorded = JSON.parse(
		readFileSync(
			repoPath(
				import.meta.url,
				`packages/internal/providers/cd/gitops/contracts/pacts/${name}.pact.json`,
			),
			"utf8",
		)
			.replaceAll("camp-prod", k8sName("camp", CAMP))
			.replaceAll("hobo-prod", k8sName("hobo", CAMP)),
	);
	for (const { request } of recorded.interactions) {
		if (request.query) request.path += `?${request.query}`;
		delete request.query;
	}
	return parsePactDocument(recorded);
}

const replay = (name: string, lifecycle: PactLifecycle) =>
	pactBackedTransport(pact(name), { lifecycle });

const ARGO_ANSWERS = {
	missing: "the root app has not created the Application yet",
	converging: "the Application is still on an older revision",
	converged: "the Application has synced the published revision and is healthy",
};

type ArgoState = keyof typeof ARGO_ANSWERS;

function world(initial: ArgoState = "missing") {
	const git = replay("cd_gitops_github", {
		initial: "unpublished",
		created: "published",
		creates: ["PATCH /repos/acme/deploy/git/refs/heads/main"],
		answers: { published: { [HEAD]: "fast-forward the branch" } },
		transitions: {
			"PATCH /repos/acme/deploy/git/refs/heads/main": "published",
		},
	});
	const argoIn = (state: ArgoState) =>
		replay("cd_gitops_argocd", {
			initial: state,
			created: state,
			creates: [],
			answers: { [state]: { [APPLICATION]: ARGO_ANSWERS[state] } },
			transitions: {},
		});
	let argo = argoIn(initial);
	const http: HttpTransport = async (request) => {
		const url = new URL(request.url);
		if (url.hostname === "argocd.example") return argo.transport(request);
		if (url.searchParams.get("ref") !== REVISION) return git.transport(request);
		const tree = git.calls.find(({ path }) => path.endsWith("/git/trees"));
		const file = JSON.parse(JSON.stringify(tree?.body)).tree.find(
			({ path }: { path: string }) => url.pathname.endsWith(path),
		);
		return {
			status: 200,
			headers: {},
			body: JSON.stringify({
				sha: "blob",
				encoding: "base64",
				content: Buffer.from(file.content).toString("base64"),
			}),
		};
	};
	return {
		http,
		commits: () => git.countCreates(),
		argo: (state: ArgoState) => {
			argo = argoIn(state);
		},
		faithful() {
			expect(git.fidelityViolations()).toEqual([]);
			expect(argo.fidelityViolations()).toEqual([]);
		},
	};
}

const publisher = {
	schemaVersion: "hobo.cd-gitops.publisher/v1",
	name: "production",
	engine: "GITOPS_ENGINE_ARGO_CD",
	repository: {
		host: "GIT_HOST_GITHUB",
		apiBaseUrl: "https://api.github.com",
		repository: "acme/deploy",
		branch: "main",
		pathPrefix: "hobo/camps",
		cloneUrl: "https://github.com/acme/deploy.git",
		credentialRef: GIT_REF,
	},
	endpoint: {
		apiBaseUrl: "https://argocd.example",
		credentialRef: ARGO_REF,
	},
};

async function open(
	options: Partial<CdRuntimeOptions> = {},
	publishers: readonly object[] = [publisher],
	name = publisher.name,
	others: readonly object[] = [],
) {
	const home = await mkdtemp(join(tmpdir(), "cd-gitops-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			gitopsPublishers: publishers,
			camps: [
				{
					campId: CAMP,
					yardId: "deploy",
					provider: "@hobo/cd-gitops",
					envType: "production",
					labels: { "hobo.cd/gitops.publisher": name },
				},
				...others,
			],
		}),
	);
	return openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: false,
		topologyFiles: [topology],
		credentials: {
			resolve: async (ref) => {
				const token = TOKENS.get(ref);
				if (!token) throw new OwnerCredentialUnavailable(ref, "not-in-store");
				return { token };
			},
		},
		...options,
	});
}

const unopened = async () => {
	throw new Error("the journal opened");
};

async function opened(options: Partial<CdRuntimeOptions>) {
	const result = await open(options);
	if (!result.ok) throw new Error(JSON.stringify(result.reasons));
	onTestFinished(() => result.value.close());
	return result.value;
}

async function promote({ cd, ctx, host }: CdRuntime) {
	await writeFile(
		join(host.cwd, "app.json"),
		JSON.stringify({
			schemaVersion: "hobo.application/v1",
			bindle: "shop",
			kind: "static",
			arch: "universal",
			platform: "portable",
			entry: "index.html",
			version: "1",
			files: ["index.html"],
		}),
	);
	await writeFile(join(host.cwd, "index.html"), "shop release");
	const recorded = await runCdDeploySubcommand(host, ["build", "record"], {
		file: "app.json",
		format: "json",
	});
	expect(recorded.ok, JSON.stringify(recorded)).toBe(true);
	const [build] = await cd.build.list({ bindle: "shop" });
	if (!build) throw new Error("the build was not recorded");
	const result = await runCdDeploySubcommand(host, ["promote", build.buildId], {
		camp: CAMP,
		format: "json",
	});
	expect(result.ok, JSON.stringify(result)).toBe(true);
	await cd.promotions.tick(ctx);
	await cd.rollouts.tick(ctx);
	expect((await cd.desired.current(CAMP))?.buildId).toBe(build.buildId);
	return build.buildId;
}

async function reconcile({ host, cd }: CdRuntime) {
	const result = await runCdDeploySubcommand(host, ["reconcile"], {
		camp: CAMP,
		format: "json",
	});
	expect(result.ok, JSON.stringify(result)).toBe(true);
	const status = await cd.desired.status(CAMP);
	if (!status) throw new Error("the Camp reported no status");
	return {
		status: status.status,
		codes: status.reasons.map(({ code }) => code),
		revision: status.resources[0]?.outputsHash,
		output: JSON.stringify(result),
	};
}

async function journal({ store, ctx }: CdRuntime) {
	const events: string[] = [];
	for await (const { event } of store.readAll({ tenant: ctx.tenant }))
		events.push(JSON.stringify(event));
	return events.join("\n");
}

describe("GitOps publisher Camps", () => {
	it("promotes a build through Git and reads back CONVERGED at the published commit", async () => {
		const target = world();
		const runtime = await opened({ http: target.http });
		await promote(runtime);

		expect(await reconcile(runtime)).toMatchObject({
			status: ReconcileStatus.CONVERGING,
			codes: ["gitops-engine-not-found"],
		});
		target.argo("converging");
		expect(await reconcile(runtime)).toMatchObject({
			status: ReconcileStatus.CONVERGING,
			codes: ["gitops-engine-not-converged"],
		});
		target.argo("converged");
		const done = await reconcile(runtime);
		expect(done).toMatchObject({
			status: ReconcileStatus.CONVERGED,
			codes: [],
			revision: REVISION,
		});
		expect(target.commits()).toBe(1);
		target.faithful();
		const shown = JSON.stringify(
			(
				await runCdDeploySubcommand(runtime.host, ["camp", "show", CAMP], {
					format: "json",
				})
			).data,
		);
		expect(shown).toContain('"status":"RECONCILE_STATUS_CONVERGED"');
		expect(shown).toContain(`"outputsHash":"${REVISION}"`);
		const recorded = done.output + (await journal(runtime));
		for (const token of TOKENS.values()) expect(recorded).not.toContain(token);
	});

	it.each([
		["Git", GIT_REF, 0],
		["Argo CD", ARGO_REF, 1],
	])(
		"blocks on a missing %s credential and keeps the locator's detail out of the record",
		async (_side, missing, commits) => {
			const target = world("converged");
			const runtime = await opened({
				http: target.http,
				credentials: {
					resolve: async (ref) => {
						if (ref === missing)
							throw new OwnerCredentialUnavailable(ref, "not-in-store");
						return { token: TOKENS.get(ref) ?? "" };
					},
				},
			});
			await promote(runtime);
			const blocked = await reconcile(runtime);
			expect(blocked).toMatchObject({
				status: ReconcileStatus.BLOCKED,
				codes: ["gitops-credential-missing"],
			});
			expect(target.commits()).toBe(commits);
			const recorded = blocked.output + (await journal(runtime));
			for (const detail of [
				missing,
				"not in the owner's store",
				...TOKENS.values(),
			])
				expect(recorded).not.toContain(detail);
		},
	);

	it.each([
		"store-unavailable",
		"no-session",
		"relay-unreachable",
		"relay-not-resolvable",
		"github-app-refused",
	] as const)(
		"waits, instead of failing the rollout, on %s",
		async (reason) => {
			const target = world("converged");
			let answers = false;
			const runtime = await opened({
				http: target.http,
				credentials: {
					resolve: async (ref) => {
						if (!answers) throw new OwnerCredentialUnavailable(ref, reason);
						return { token: TOKENS.get(ref) ?? "" };
					},
				},
			});
			await promote(runtime);
			expect(await reconcile(runtime)).toMatchObject({
				status: ReconcileStatus.CONVERGING,
				codes: ["gitops-credential-unavailable"],
			});
			answers = true;
			expect((await reconcile(runtime)).status).toBe(ReconcileStatus.CONVERGED);
		},
	);

	it("blocks when the Git host refuses the credential", async () => {
		const runtime = await opened({
			http: async () => ({ status: 403, headers: {}, body: "{}" }),
		});
		await promote(runtime);
		expect(await reconcile(runtime)).toMatchObject({
			status: ReconcileStatus.BLOCKED,
			codes: ["gitops-host-auth-failed"],
		});
	});

	it("never reports a target that stays behind as converged, and fails the promotion at the deadline", async () => {
		const target = world("converging");
		let time = Date.UTC(2026, 11, 1);
		const runtime = await opened({ http: target.http, now: () => time });
		const buildId = await promote(runtime);
		const { cd, ctx } = runtime;
		const state = async () =>
			(await cd.promotions.list({ campId: CAMP })).find(
				(promotion) => promotion.buildId === buildId,
			)?.state;
		for (const wait of [
			60_000,
			CD_DEFAULTS.verificationProgressDeadlineMs - 60_000,
			1,
		]) {
			expect(await reconcile(runtime)).toMatchObject({
				status: ReconcileStatus.CONVERGING,
				codes: ["gitops-engine-not-converged"],
			});
			expect(PromotionState[(await state()) ?? 0]).toBe("ROLLING_OUT");
			time += wait;
			await cd.rollouts.tick(ctx);
			await cd.promotions.tick(ctx);
		}
		expect(PromotionState[(await state()) ?? 0]).toBe("FAILED");
		expect(target.commits()).toBe(1);
		expect(await journal(runtime)).toContain("rollout-progress-deadline");
	});

	it("sends nothing to Git or Argo CD under --simulate", async () => {
		const runtime = await opened({
			simulate: true,
			http: async ({ url }) => {
				throw new Error(`unexpected request ${url}`);
			},
		});
		await promote(runtime);
		expect((await reconcile(runtime)).status).toBe(ReconcileStatus.CONVERGED);
	});

	it("gives the CD host a publisher reconciler and registers both engines", async () => {
		const runtime = await opened({ http: world().http });
		expect(runtime.cd.engines.names()).toEqual([
			`argo-cd:${CAMP}`,
			publisher.name,
		]);
		expect(runtime.publisher([CAMP]).mode).toBe(ReconcilerMode.PUBLISHER);
		expect((await runtime.cd.topology.camp(CAMP))?.management).toBe(
			CampManagement.MANAGED,
		);
		const host = await composeCdHost({ runtime, holderId: "test" });
		expect(host.refusals).toEqual([]);
	});

	it("sends each Camp of a mixed topology to its own reconciler, and ticks while one waits", async () => {
		const packages = campIdOf("deploy", "packages");
		const result = await open({ http: world().http }, undefined, undefined, [
			{
				campId: packages,
				yardId: "deploy",
				provider: "npm",
				envType: "production",
			},
		]);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		const runtime = result.value;
		onTestFinished(() => runtime.close());
		const seen: string[] = [];
		let status = ReconcileStatus.CONVERGING;
		let code = "";
		const recording =
			(
				name: string,
				reconcilerFor: CdRuntime["publisher"],
				answer: () => Parameters<
					typeof create<typeof ReconcileObservationRecordSchema>
				>[1],
			): CdRuntime["publisher"] =>
			(ids, holder) => ({
				...reconcilerFor(ids, holder),
				reconcileOnce: async (campId) => {
					seen.push(`${name} ${campId}`);
					return create(ReconcileObservationRecordSchema, {
						campId,
						...answer(),
					});
				},
			});
		const host = await composeCdHost({
			holderId: "test",
			runtime: {
				...runtime,
				conductor: recording("conductor", runtime.conductor, () => ({
					status: ReconcileStatus.CONVERGED,
				})),
				publisher: recording("publisher", runtime.publisher, () => ({
					status,
					reasons: [{ code }],
				})),
			},
		});
		for (const [answer, reason, ok] of [
			[ReconcileStatus.CONVERGING, "gitops-engine-not-converged", true],
			[ReconcileStatus.CONVERGING, "gitops-credential-unavailable", false],
			[ReconcileStatus.BLOCKED, "gitops-engine-degraded", false],
		] as const) {
			status = answer;
			code = reason;
			const pass = await host.pass();
			expect(pass.reconciled.find(({ campId }) => campId === CAMP)?.ok).toBe(
				ok,
			);
			expect(pass.tick.steps.length).toBeGreaterThan(0);
		}
		expect(new Set(seen)).toEqual(
			new Set([`publisher ${CAMP}`, `conductor ${packages}`]),
		);
	});

	it.each([
		[
			"a store path",
			{ ...publisher.endpoint, credentialRef: "vault://argo" },
			{},
		],
		[
			"a stored GitHub token",
			publisher.endpoint,
			{ credentialRef: "owner://GIT" },
		],
		[
			"another repository's installation",
			publisher.endpoint,
			{ credentialRef: "github-app://acme/other" },
		],
	])(
		"refuses %s before opening the journal",
		async (_case, endpoint, repository) => {
			const result = await open({ openStore: unopened }, [
				{
					...publisher,
					endpoint,
					repository: { ...publisher.repository, ...repository },
				},
			]);
			expect(result).toMatchObject({
				ok: false,
				reasons: [{ code: "cd-gitops-publisher-invalid" }],
			});
		},
	);

	it("refuses duplicate publisher names and a Camp whose publisher is not declared", async () => {
		expect(
			await open({ openStore: unopened }, [publisher, publisher]),
		).toMatchObject({
			ok: false,
			reasons: [{ code: "cd-gitops-publisher-invalid" }],
		});
		expect(
			await open({ openStore: unopened }, [publisher], "staging"),
		).toMatchObject({
			ok: false,
			reasons: [{ code: "cd-gitops-publisher-unknown" }],
		});
	});
});
