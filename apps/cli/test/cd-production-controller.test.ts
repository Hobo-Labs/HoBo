import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { projectReleaseUpgrade } from "@hobo/cd-core/compose";
import { planIdentity } from "@hobo/cd-core/promotion";
import {
	createReleaseActionService,
	parseReleaseActionRequest,
} from "@hobo/cd-core/service";
import { expect, it, onTestFinished } from "vitest";
import type { ManagedRelease } from "../src/_generated/cue/controller/types.js";
import { desktopTarget } from "../src/cd-desktop.js";
import { nativeConfigurationDigest } from "../src/cd-native-release-bindings.js";
import { playVersionTarget } from "../src/cd-play-version-adoption.js";
import { openProductionController } from "../src/cd-production-controller.js";
import { orderedReleaseInputs } from "../src/cd-release-graph.js";
import { bindHostedRelease } from "../src/cd-release-hosts.js";
import { stageReleaseApplication } from "../src/cd-release-sources.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";
import { configuration } from "./support/cd-production-controller.js";
import { published, releaseFixture } from "./support/cd-release-inputs.js";
import { servePublishedSources } from "./support/cd-source-server.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const tenant = "local";
const app = "shop";
const credentialRef = "owner://NETLIFY_RELEASE";
const register = "owner://HOBO_CD_RELEASE_CONTROLLER";
it("distinguishes an unconfigured writer from inaccessible or malformed authority", async () => {
	expect(
		await openProductionController("", tenant, {
			async resolve(ref) {
				throw new OwnerCredentialUnavailable(ref, "not-in-store");
			},
		}),
	).toBeUndefined();
	await expect(
		openProductionController("", tenant, {
			async resolve(ref) {
				throw new OwnerCredentialUnavailable(ref, "no-session");
			},
		}),
	).rejects.toThrow("Release authority unavailable");
	for (const value of [
		{ v: 1, tenant: "foreign" },
		{ tenant, v: 1, active: { credentialRef: "owner://" } },
		{ v: 1, tenant, unexpected: true },
	])
		await expect(
			openProductionController("", tenant, {
				async resolve() {
					return { token: JSON.stringify(value) };
				},
			}),
		).rejects.toThrow("Release authority unavailable");
});

it("pins a real adopted release, persists independent review and denies stale authorization or missing cohort approval", () =>
	verifyReview(false));
it("executes an approved graph only after each dependency soaks and each target passes its writer gate", () =>
	verifyReview(true));
async function verifyReview(graph: boolean) {
	const home = await mkdtemp(join(tmpdir(), "controller-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const server = await servePublishedSources();
	onTestFinished(() => server.close());
	const { id, runtime, submit, state } = await releaseFixture(
		home,
		"https",
		false,
		server.transfer,
	);
	onTestFinished(() => runtime.close());
	expect((await submit()).ok).toBe(true);
	const { ctx, cd } = runtime;
	const evidence = (await cd.releases.get(id, ctx))?.bindings[0]
		?.evidenceRefs[0];
	if (!evidence) throw new Error("Missing adoption evidence");
	const issuedAt = ctx.now();
	const expiresAt = issuedAt + 90000;

	const active = configuration(id, evidence, issuedAt);
	const second = structuredClone(active);
	second.stepId = "publishwest";
	second.target.campId = "east";
	second.target.project = "sitetwo";
	second.target.resourceId = "https://second.netlify.app";
	second.dependsOn = [active.stepId];
	for (const row of second.dependencies) row.dependency = active.stepId;
	if (graph) {
		active.ceilingMinor = 16;
		second.ceilingMinor = 16;
	}
	const roles = new Map([
		["author", "proposal-agent"],
		["approver", "approver"],
		["executor", "executor"],
	] as const);
	const reads: string[] = [];
	const controller = await openProductionController(home, tenant, {
		async resolve(ref) {
			reads.push(ref);
			if (ref === register)
				return {
					token: JSON.stringify({
						tenant,
						v: 1,
						...(graph ? { steps: [active, second] } : { active }),
					}),
				};
			if (ref !== "owner://HOBO_CD_OPERATOR_HOST")
				throw new Error("Unexpected credential request");
			return {
				token: JSON.stringify({
					tenant,
					v: 1,
					audience: "cd-operator",
					origin: "https://acme.example",
					grants: [...roles].map(([actor, role]) => ({
						actor,
						role,
						sessionDigest: hash(actor),
						apps: [app],
						issuedAt,
						expiresAt,
					})),
				}),
			};
		},
	});
	if (!controller) throw new Error("Missing controller");
	const hosted = controller.runtime.hostedRelease;
	if (!hosted) throw new Error("Missing provider");
	const staged = await stageReleaseApplication(runtime, id, "web");
	if (!staged.ok) throw new Error("Missing retained content");
	const files = staged.value.application.files;
	let posts = 0;
	let title = "";
	const fetchImpl: typeof fetch = async (url, init) => {
		const req = new Request(url, init);
		const u = new URL(req.url);
		const site = u.pathname.includes("/sites/sitetwo") ? "sitetwo" : "site";
		const name = site === "site" ? "checkout" : "second";
		if (
			["draft--checkout.netlify.app", "draft--second.netlify.app"].includes(
				u.hostname,
			)
		) {
			const content = files.get(u.pathname.slice(1));
			return content
				? new Response(Uint8Array.from(content))
				: new Response(null, { status: 404 });
		}
		if (u.hostname !== "api.netlify.com") throw new Error("Unexpected host");
		if (u.pathname.endsWith(`/sites/${site}`))
			return Response.json({
				id: site,
				name,
				account_id: "team",
				ssl_url: `https://${name}.netlify.app`,
				published_deploy: {
					state: "ready",
					id: "old",
					site_id: site,
					locked: false,
				},
				build_settings: {},
			});
		if (u.pathname.endsWith("/files"))
			return Response.json(
				[...files].map(([path, bytes]) => ({
					path: `/${path}`,
					size: bytes.length,
					sha: createHash("sha1").update(bytes).digest("hex"),
				})),
			);
		if (req.method === "POST") {
			posts++;
			title = u.searchParams.get("title") ?? "";
		}
		return Response.json({
			id: "draft",
			site_id: site,
			locked: false,
			state: "ready",
			draft: true,
			title,
			deploy_ssl_url: `https://draft--${name}.netlify.app`,
			required: [],
		});
	};
	const bound = controller.bind({
		...runtime,
		hostedRelease: (plan) =>
			bindHostedRelease(
				runtime,
				plan,
				{
					...hosted,
					fetchImpl,
					credentials: {
						async resolve(ref) {
							reads.push(ref);
							if (ref !== credentialRef)
								throw new Error("Unexpected credential request");
							return { token: "scoped" };
						},
					},
					http: async () => {
						throw new Error("Unexpected network");
					},
				},
				(session, id, key) =>
					stageReleaseApplication({ ...runtime, ctx: session.ctx }, id, key),
			),
	});
	const base = {
		v: 1 as const,
		app,
		reason: "review staged release",
		subjectId: id,
	};
	const inspect = parseReleaseActionRequest({
		...base,
		verb: "propose",
		idempotencyKey: "lookup",
		expectedVersion: 0,
		params: { targetId: hash("unselected") },
	});
	if (!inspect) throw new Error("Bad request");
	const subject = await bound.current(inspect, ctx);
	if (!subject) throw new Error("Missing subject");
	const { targetId, planDigest } = subject;
	const service = createReleaseActionService({
		...bound,
		tenant,
		journal: runtime.store,
		async role(actor) {
			return actor.id === "author"
				? "proposal-agent"
				: actor.id === "approver"
					? "approver"
					: "executor";
		},
		sources: {
			async inspect() {
				throw new Error("Unexpected source");
			},
		},
		releases: {
			async adopt() {
				throw new Error("Unexpected write");
			},
		},
	});
	const command = (verb: "approve" | "execute", key: string, actor: string) =>
		service.dispatch(
			{
				...base,
				verb,
				idempotencyKey: key,
				expectedVersion: verb === "approve" ? 1 : 2,
				params: { planDigest },
			},
			{ ...ctx, principal: { kind: "user", id: actor } },
		);
	const proposed = await service.dispatch(
		{
			...base,
			verb: "propose",
			idempotencyKey: "proposal",
			expectedVersion: 0,
			params: { targetId },
		},
		{ ...ctx, principal: { kind: "user", id: "author" } },
	);
	expect(proposed.reason).toBe("ACCEPTED");
	expect((await bound.current(inspect, ctx))?.version).toBe(1);
	active.costMinor = 8;
	expect((await command("approve", "stale", "approver")).reason).toBe(
		"STALE_PLAN",
	);
	active.costMinor = 7;
	expect((await command("approve", "review", "approver")).reason).toBe(
		"ACCEPTED",
	);
	expect((await command("approve", "review", "approver")).reason).toBe(
		"ACCEPTED",
	);
	expect((await bound.current(inspect, ctx))?.version).toBe(2);
	expect((await command("execute", "unadmitted", "executor")).reason).toBe(
		"APPROVAL_REQUIRED",
	);
	if (graph) {
		second.costMinor = 8;
		expect((await command("execute", "edited-step", "executor")).reason).toBe(
			"STALE_PLAN",
		);
		second.costMinor = 7;
		second.quote.reservedMinor = 10;
		expect(
			(await command("execute", "aggregate-overrun", "executor")).reason,
		).toBe("APPROVAL_REQUIRED");
		second.quote.reservedMinor = 7;
	}
	active.quote.costMinor = 9;
	expect((await command("execute", "over-budget", "executor")).reason).toBe(
		"APPROVAL_REQUIRED",
	);
	expect(reads).not.toContain(credentialRef);
	active.quote.costMinor = 7;
	const cutover = controller.cutover;
	const proof = parseDigest(evidence);
	if (!cutover || !proof) throw new Error("Missing cutover");
	const projection = await projectReleaseUpgrade({
		tenant,
		store: runtime.store,
		resolve: async () => ({
			release: JSON.stringify(published.fixture.release),
			evidenceDigest: proof,
		}),
		verifyNormalized: async () => staged.ok,
	});
	if (!projection.ok) throw new Error("Cannot project");
	const { camps, freight, holds } = projection.value;
	const administrator = {
		...ctx,
		principal: { kind: "user" as const, id: "admin" },
	};
	async function enable(
		row: ManagedRelease,
		targetId: ReturnType<typeof hash>,
	) {
		if (!cutover) throw new Error("Missing cohort");
		const cohort = { tenant, app, targetId, capability: "stage" };
		row.gate = {
			legacyDigest: planIdentity({ camps, freight, holds }),
			approvals: hash("approvals"),
			retention: hash("retention"),
			recovery: hash("recovery"),
			observedRevision: "old",
			expectedRevision: "old",
			generation: 1,
			version: 0,
			approvedAt: ctx.now(),
			expiresAt,
			allowed: true,
			credentialsReady: true,
			writers: [{ version: 2, drained: false }],
			administrator: "admin",
		};
		const comparison = await cutover.administer(
			{ cohort, action: "compare", version: 0 },
			administrator,
		);
		expect(comparison).toMatchObject({ ok: true, value: { canEnable: true } });
		if (
			!comparison.ok ||
			!("comparison" in comparison.value) ||
			!comparison.value.comparison
		)
			throw new Error("No comparison");
		for (const mode of ["shadow", "enabled"] as const) {
			const approval = hash(mode + targetId);
			const { version } = row.gate;
			row.gate.change = {
				approval,
				mode,
				comparison: comparison.value.comparison,
				proposer: hash("a"),
				approver: hash("b"),
				approvedAt: ctx.now(),
				expiresAt,
			};
			const change = await cutover.administer(
				{
					cohort,
					version,
					approval,
					comparison: comparison.value.comparison,
					action: mode === "shadow" ? "shadow" : "enable",
				},
				administrator,
			);
			expect(change).toMatchObject({ ok: true });
			row.gate.version++;
		}
	}
	await enable(active, targetId);
	roles.delete("approver");
	expect((await command("execute", "revoked", "executor")).reason).toBe(
		"REVOKED",
	);
	expect(posts).toBe(0);
	roles.set("approver", "approver");
	const result = await command("execute", "dispatch", "executor");
	expect(result.reason).toBe("ACCEPTED");
	expect(await command("execute", "dispatch", "executor")).toEqual(result);
	expect((await command("execute", "advance", "executor")).reason).toBe(
		"ACCEPTED",
	);
	expect(posts).toBe(1);
	if (graph) {
		expect(result.evidenceRefs).toHaveLength(4);
		expect(result.evidenceRefs[0]).toBe(planDigest);
		const operationId = result.evidenceRefs[1];
		if (!operationId) throw new Error("Missing operation");
		expect(operationId).toBe(result.operationId);
		state.clock += 61000;
		active.history = [1, 60001].map((offset) => ({
			operationId,
			evidenceDigest: hash(String(offset)),
			revision: "draft",
			observedAt: issuedAt + offset,
			windowStart: issuedAt + offset - 1,
			windowEnd: issuedAt + offset,
			numerator: 4,
			denominator: 4,
		}));
		expect((await command("execute", "soaked", "executor")).reason).toBe(
			"ACCEPTED",
		);
		expect(posts).toBe(1);
		const secondId = hash(
			`hobo.target.v1\n${canonicalJson({ ...second.target })}`,
		);
		await enable(second, secondId);
		const done = await command("execute", "gated", "executor");
		expect(done.reason).toBe("ACCEPTED");
		expect(posts).toBe(2);
		expect((await command("execute", "reconcile", "executor")).reason).toBe(
			"ACCEPTED",
		);
		expect(posts).toBe(2);
	}
	active.sourceEvidence = hash("incorrect");
	expect(await bound.current(inspect, ctx)).toBeUndefined();
}
function order([first, ...rest]: ManagedRelease[]) {
	if (!first) throw new Error("Missing review steps");
	return orderedReleaseInputs({ tenant, v: 1, steps: [first, ...rest] });
}
it("validates exact membership, required assignments, target identity and predecessor order", () => {
	const primary = configuration(hash("release"), hash("source"), 1);
	const secondary = structuredClone(primary);
	secondary.stepId = "android";
	secondary.target.provider = "google-play";
	secondary.credentialRef = "owner://SECOND";
	secondary.memberKey = "mobile";
	secondary.dependsOn = [primary.stepId];

	expect(order([primary, secondary])).toEqual([primary, secondary]);
	expect(() =>
		orderedReleaseInputs({ tenant, v: 1, active: primary, steps: [secondary] }),
	).toThrow();
	for (const graph of [
		[secondary, primary],
		[primary, { ...secondary, dependsOn: ["unknown"] }],
		[primary, { ...secondary, releaseId: hash("other") }],
		[primary, { ...secondary, originHold: hash("old") }],
		[primary, { ...secondary, target: primary.target }],
		[primary, { ...secondary, credentialRef: primary.credentialRef }],
		[primary, { ...secondary, generation: 2 }],
		[
			{ ...primary, required: false },
			{ ...secondary, required: false },
		],
	])
		expect(() => order(graph)).toThrow();
});
it("requires an ordered, fully reviewed 5, 25 and 100 percent canary lane", () => {
	const r = configuration(hash("release"), hash("source"), 1);
	r.target.provider = "cloudflare";
	r.stateVersion = "00000000-0000-0000-0000-000000000001";

	const a: ManagedRelease = { ...r, stepId: "five", canaryPercent: 5 };
	const b: ManagedRelease = {
		...r,
		stepId: "quarter",
		canaryPercent: 25,
		stateVersion: "receipt/five",
		dependsOn: ["five"],
	};
	const c: ManagedRelease = {
		...r,
		stepId: "full",
		canaryPercent: 100,
		stateVersion: "receipt/quarter",
		dependsOn: ["quarter"],
	};
	expect(order([a, b, c])).toEqual([a, b, c]);
	for (const rows of [
		[a, b],
		[a, c, b],
		[{ ...a, stateVersion: "receipt/made-up" }, b, c],
		[a, b, { ...c, stateVersion: "receipt/five" }],
		[a, b, { ...c, stateVersion: "fake" }],
		[a, b, c, { ...r, stepId: "other" }],
		[a, b, { ...c, memberKey: "other" }],
		[a, { ...b, dependsOn: [] }, c],
		[a, b, { ...c, revision: "different" }],
	])
		expect(() => order(rows)).toThrow();
});
async function configured(active: ManagedRelease) {
	return openProductionController("", tenant, {
		async resolve(ref) {
			if (ref !== register) throw new Error("Unexpected request");
			return { token: JSON.stringify({ v: 1, tenant, active }) };
		},
	});
}
it("enrolls immutable Worker allocations and refuses a mismatched version reference", async () => {
	const c = configuration(hash("release"), hash("source"), 1);
	c.target = {
		...c.target,
		provider: "cloudflare",
		environment: "production",
		resourceId: "shop",
		project: "shop",
		account: "a".repeat(32),
	};
	c.revision = "00000000-0000-0000-0000-000000000002";
	c.predecessorId = "00000000-0000-0000-0000-000000000001";
	const shared = { bindingsDigest: hash("bindings"), etag: "expected" };
	c.worker = {
		previous: {
			...shared,
			versionId: c.predecessorId,
			moduleDigest: hash("old"),
		},
		candidate: { ...shared, versionId: c.revision, moduleDigest: hash("new") },
	};
	expect((await configured(c))?.runtime.hostedRelease).toBeDefined();
	c.worker.candidate.versionId = c.predecessorId;
	await expect(configured(c)).rejects.toThrow();
});

it("scopes published Lambda credentials to one camp and refuses architecture drift", async () => {
	const c = configuration(hash("release"), hash("source"), 1);
	c.target = {
		...c.target,
		provider: "aws-lambda",
		environment: "production",
		resourceId: "shop",
		project: "us-east-1",
		account: "123456789012",
	};
	c.revision = "7";
	c.os = "linux";
	c.arch = "arm64";
	c.lambda = {
		alias: "live",
		architecture: "arm64",
		runtime: "nodejs22.x",
		handler: "index.handler",
		memoryMb: 512,
		timeoutSeconds: 30,
		reservedConcurrency: 1,
		digest: hash("zip"),
		executionRoleArn: "arn:aws:iam::123456789012:role/runtime",
		ownershipRef: hash("owner"),
	};
	expect(await configured(c)).toMatchObject({
		awsCredentialRef: c.credentialRef,
		awsCredentialScope: "cd-realize:west",
	});
	c.arch = "x64";
	await expect(configured(c)).rejects.toThrow();
});
it.each(["google-play", "desktop"] as const)(
	"requires separately signed scope and payload for %s",
	async (provider) => {
		const now = Date.now();
		const c = configuration(hash("release"), hash("source"), now);
		const key = generateKeyPairSync("ed25519");
		const publicKeyPem = key.publicKey
			.export({ format: "pem", type: "spki" })
			.toString();
		const credentialRef =
			provider === "desktop" ? "owner://FEED" : "owner://PLAY";
		c.credentialRef = credentialRef;
		const payload = hash("package");
		const platformSigner = hash("uploader");
		const native =
			provider === "google-play"
				? playVersionTarget.parse({
						type: "google-play",
						credentialRef,
						account: "123",
						packageName: "com.example.shop",
						track: "internal",
						versionCode: 10,
						variant: "aab",
						formFactor: "phone",
						appSigningCertificate: hash("signer"),
						uploadCertificate: platformSigner,
						payload,
						editId: "reviewed",
						allowUpload: false,
						expectedTrack: { track: "internal", releases: [] },
					})
				: desktopTarget.parse({
						type: "desktop-feed",
						credentialRef,
						root: "/var/empty/feed",
						sequence: 1,
						publicKeyPem,
						policy: {
							platformSigner,
							channel: "internal",
							stateRoot: "/var/empty/state",
							rootExpiresAt: c.expiresAt + 5000,
							expiresAt: c.expiresAt,
							operationId: "one",
							expectedSequence: 0,
						},
					});
		c.os = provider === "desktop" ? "linux" : "android";
		c.revision = "10";
		c.target = {
			...c.target,
			provider,
			account: "123",
			project: "com.example.shop",
			resourceId: "internal",
		};
		c.selectionJson = JSON.stringify(native);
		const proof = {
			tenant,
			releaseId: c.releaseId,
			memberKey: c.memberKey,
			credentialRef,
			configuration: nativeConfigurationDigest(native),
			sourceEvidence: c.sourceEvidence,
			payload,
			signerIdentity: "publisher",
			platformSigner,
			verifiedAt: now,
			expiresAt: c.expiresAt,
		};
		const signature = sign(
			null,
			Buffer.from(planIdentity(["hobo.native-proof/v1", proof])),
			key.privateKey,
		).toString("base64");
		c.signedProof = { payload: JSON.stringify(proof), signature };
		const open = () =>
			openProductionController("", tenant, {
				async resolve(ref) {
					if (ref === "owner://HOBO_CD_RELEASE_PRODUCER_KEY")
						return { token: publicKeyPem };
					if (ref !== register) throw new Error("Unexpected credential access");
					return { token: JSON.stringify({ v: 1, tenant, active: c }) };
				},
			});
		const admitted = await open();
		expect(admitted?.runtime.nativeRelease).toBeDefined();
		if (provider === "desktop")
			expect(admitted?.runtime.desktopTrust).toBeDefined();
		else expect(admitted?.runtime.nativeRelease?.play).toBeDefined();
		c.signedProof.payload = JSON.stringify({
			...proof,
			payload: hash("different"),
		});
		await expect(open()).rejects.toThrow("Release authority unavailable");
	},
);
it("binds Kubernetes to separate owner inventory and cluster identities and rejects mutable image names", async () => {
	const c = configuration(hash("release"), hash("source"), 1);
	c.target = {
		...c.target,
		provider: "kubernetes",
		environment: "production",
		resourceId: "uid",
		project: "shop",
		account: "cluster-a",
	};
	c.os = "linux";
	c.arch = "arm64";
	c.cluster = {
		profileRef: "clusterprofile/fleet/west/primary",
		server: "https://cluster.example",
		name: "shop",
		container: "api",
		image: `registry.example/shop@${hash("new")}`,
		previousImage: `registry.example/shop@${hash("old")}`,
	};
	c.selectionJson = JSON.stringify({
		schemaVersion: "hobo.cd-kube-fleet.cluster-profiles/v1",
		hub: {
			schemaVersion: "hobo.cd-kube-fleet.hub/v1",
			name: "hub",
			kind: "HUB_KIND_CLUSTER_INVENTORY",
			apiBaseUrl: "https://hub.example:6443",
			credentialRef: "owner://INVENTORY",
			auth: "KUBE_AUTH_BEARER",
		},
		yardId: "yard-us",
		stationId: "station-us",
		provider: "kubernetes",
		envType: "prod",
		regions: ["us-west-1"],
	});
	expect((await configured(c))?.runtime.hostedRelease?.profiles).toBeDefined();
	c.cluster.image = "registry.example/shop:latest";
	await expect(configured(c)).rejects.toThrow();
});
