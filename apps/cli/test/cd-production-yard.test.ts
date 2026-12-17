import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { create, toJsonString } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	CD_DEFAULTS,
	FreightOrigin,
	PromotionState,
	ReleaseRecordSchema,
	SetOrigin,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { projectReleaseUpgrade } from "@hobo/cd-core/compose";
import {
	parseRelease,
	ReleaseBindingRecordSchema,
	releaseId,
} from "@hobo/cd-core/freight";
import {
	fileIndexDigest,
	normalizeApplicationRelease,
} from "@hobo/cd-core/ingest";
import { planIdentity } from "@hobo/cd-core/promotion";
import {
	createReleaseActionService,
	parseReleaseActionRequest,
} from "@hobo/cd-core/service";
import { expect, it, onTestFinished } from "vitest";
import type { ManagedRelease } from "../src/_generated/cue/controller/types.js";
import { readApplication } from "../src/cd-application.js";
import { openProductionController } from "../src/cd-production-controller.js";
import {
	type ApplicationSources,
	stageReleaseApplication,
} from "../src/cd-release-sources.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import { readYardTrail } from "../src/cd-yard-trail.js";
import { isJsonObject } from "../src/json.js";
import { configuration } from "./support/cd-production-controller.js";

const app = "shop";
const tenant = "local";
const station = "team";
const source = campIdOf("north", "staging");
const live = campIdOf("south", "production");
const key = "web";
const hash = (s: string) => sha256Digest(Buffer.from(s));
function retained(version: string, fault?: "extra-file" | "wrong-version") {
	const image = "registry.example.test/shop@" + hash(version);
	const descriptor = {
		schemaVersion: "hobo.application/v1",
		bindle: app,
		version: fault === "wrong-version" ? "3.1.1" : version,
		kind: "static",
		entry: "index.html",
		files: ["index.html"],
		platform: "portable",
		arch: "universal",
		dependsOn: ["api"],
		services: [
			{
				name: "api",
				directory: "api",
				kind: "oci",
				entry: "image.ref",
				files: ["image.ref"],
				platform: "linux",
				arch: "x64",
			},
		],
	};
	const files = new Map([
		["index.html", Buffer.from("web " + version)],
		["api/image.ref", Buffer.from(image)],
		["hobo.application.json", Buffer.from(JSON.stringify(descriptor))],
	]);
	if (fault === "extra-file") files.set("unreviewed", Buffer.from("unclaimed"));
	const content = fileIndexDigest(files);
	const parsed = parseRelease(
		JSON.stringify({
			app,
			v: 1,
			version,
			members: [
				{
					key,
					os: "portable",
					arch: "universal",
					type: "static",
					entry: "index.html",
					content,
				},
			],
		}),
	);
	if (!parsed.ok) throw new Error("Invalid release fixture");
	const evidence = Buffer.from("source evidence " + version);
	return {
		release: parsed.value,
		id: releaseId(parsed.value),
		files,
		version,
		content,
		image,
		evidence,
		proof: sha256Digest(evidence),
	};
}
const releases = [retained("1.0.0"), retained("2.0.0")];
const origin = hash("local test repository");
const sources: ApplicationSources = {
	policy: {
		version: hash("v1"),
		required: "producer-verified",
		repository: "https://github.com/acme/shop",
		workflow: ".github/workflows/release.yml",
		ref: "refs/tags/v1",
		issuer: "https://token.actions.githubusercontent.com",
		builderId: "runner",
		signerIdentity: "release",
		maxAgeMs: 300000,
		clockSkewMs: 0,
	},
	authorize: async () => false,
	allowsOrigin: () => false,
	select: async () => undefined,
	verifyReleaseSelection: async (input) =>
		releases.some(
			(v) =>
				v.id === releaseId(input.release) &&
				input.bindings[0]?.evidenceRefs[0] === v.proof,
		),
	retention: {
		residency: "west",
		async receipt(id, member) {
			const v = releases.find((r) => r.id === id);
			if (v && member === key)
				return {
					destination: "stage",
					source: {
						origin,
						evidence: [v.proof],
						artifact: create(ArtifactRefSchema, {
							name: key,
							kind: ArtifactKind.PACKAGE,
							digest: v.content,
						}),
					},
				};
		},
		async authorize(scope) {
			const v = releases.find((r) => r.id === scope.releaseId);
			if (v && scope.origin === origin)
				return {
					mode: "mirror",
					origin,
					digest: v.content,
					signerEvidence: [v.proof],
					copyAllowed: true,
					residency: "west",
					dependencies: [],
				};
		},
	},
};
async function record({ cd, ctx }: CdRuntime, v: ReturnType<typeof retained>) {
	const prepared = await normalizeApplicationRelease(
		{
			release: v.release,
			memberKey: key,
			payload: { kind: "directory", files: v.files },
		},
		{ tenant, artifacts: cd.artifacts },
		ctx,
	);
	if (!prepared.ok) throw new Error(JSON.stringify(prepared.reasons));
	await cd.artifacts.put(
		v.evidence,
		{ name: "evidence", kind: ArtifactKind.PACKAGE, mediaType: "text/plain" },
		ctx,
	);
	const { manifest, freightId } = prepared.value;
	const freight = await cd.freight.record(
		{ manifest, origin: FreightOrigin.SOURCE_DISCOVERY },
		ctx,
	);
	if (!freight.ok) throw new Error(JSON.stringify(freight.reasons));
	const accepted = await cd.releases.record(
		{
			release: v.release,
			bindings: [
				create(ReleaseBindingRecordSchema, {
					key,
					freightId,
					evidenceRefs: [v.proof],
				}),
			],
			selection: { kind: "manifest", ref: origin },
		},
		ctx,
	);
	if (!accepted.ok) throw new Error(JSON.stringify(accepted.reasons));
	return { ...v, freightId };
}
type Release = Awaited<ReturnType<typeof record>>;
const roles = new Map([
	["author", "proposal-agent"],
	["approver", "approver"],
	["executor", "executor"],
	["responder", "incident-operator"],
] as const);

it("refuses retained archives with an incomplete service graph or a substituted application version", async () => {
	const initial = await openCdRuntime({
		home: tmpdir(),
		cwd: tmpdir(),
		env: {},
		simulate: true,
	});
	if (!initial.ok) throw new Error("No artifact store");
	const { ctx, cd } = initial.value;
	onTestFinished(() => initial.value.close());
	for (const fault of ["extra-file", "wrong-version"] as const) {
		const { release, files } = retained("1.0.0", fault);
		const normalized = await normalizeApplicationRelease(
			{ release, memberKey: key, payload: { kind: "directory", files } },
			{ tenant, artifacts: cd.artifacts },
			ctx,
		);
		if (!normalized.ok) throw new Error("Invalid release fixture");
		await expect(
			readApplication(normalized.value.manifest, cd.artifacts),
		).rejects.toThrow("Retained Bindle");
	}
});
it("ships a reviewed Bindle through mixed Yard products and recovers only the exact predecessor", async () => {
	const home = await mkdtemp(join(tmpdir(), "review-yard-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const topologyPath = join(home, "release-yard.mjs");
	const grantPath = join(home, "release-yard-grants.json");
	const topology = await readFile(
		new URL("./support/cd-production-yard.mjs", import.meta.url),
		"utf8",
	);
	const owned = { mode: 0o600 };
	await writeFile(topologyPath, topology, owned);
	await symlink(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(home, "node_modules"),
		"dir",
	);
	let clock = Date.UTC(2026, 10, 1);
	const options = {
		home,
		cwd: home,
		env: { HOBO_STATION: station },
		simulate: false,
		now: () => clock,
		applicationSources: sources,
	};
	const initial = await openCdRuntime(options);
	if (!initial.ok) throw new Error(JSON.stringify(initial.reasons));
	let runtime = initial.value;
	onTestFinished(() => runtime.close());
	const recorded: Release[] = [];
	for (const release of releases) recorded.push(await record(runtime, release));
	const [one, two] = recorded;
	if (!one || !two) throw new Error("Missing releases");
	const grants = JSON.stringify(
		[
			["north", "jade", source],
			["south", "oak", live],
		].map(([yard, provider, camp]) => ({
			tenant,
			camp,
			bindle: app,
			allowed: recorded.map((v) => v.freightId),
			delivery: {
				type: "yard",
				yard,
				junction: "shop-link",
				station,
				products: [
					{ resource: "api", productId: provider + ".container/v1" },
					{ resource: "application", productId: provider + ".web/v1" },
				],
			},
		})),
	);
	await writeFile(grantPath, grants, owned);
	let current: ManagedRelease | undefined;
	const credentials = {
		async resolve(ref: string) {
			if (ref === "owner://HOBO_CD_RELEASE_CONTROLLER")
				return { token: JSON.stringify({ v: 1, tenant, active: current }) };
			if (ref !== "owner://HOBO_CD_OPERATOR_HOST")
				throw new Error("Unexpected credential");
			return {
				token: JSON.stringify({
					v: 1,
					tenant,
					audience: "cd-operator",
					origin: "https://acme.example",
					grants: [...roles].map(([actor, role]) => ({
						actor,
						role,
						sessionDigest: hash(actor),
						apps: [app],
						issuedAt: clock,
						expiresAt: clock + 90000,
					})),
				}),
			};
		},
	};
	let generation = 0;
	const versions = new Map<string, number>();
	const admin = { kind: "user" as const, id: "admin" };
	async function prepare(
		release: Release,
		campId: typeof source,
		prior: string,
		upstream?: string,
		restoreSetId?: string,
	) {
		const active = configuration(release.id, release.proof, clock);
		active.generation = generation++;
		active.expiresAt = clock + 850000;
		active.quote.expiresAt = active.expiresAt;
		active.predecessorId = prior;
		active.revision = release.version;
		active.credentialRef = "owner://YARD_SITE";
		active.target = {
			app,
			campId,
			account: station,
			project: "shop-link",
			provider: "yard",
			resourceId: campId === live ? "south" : "north",
			environment: campId === live ? "production" : "candidate",
		};
		active.selectionJson = JSON.stringify({
			kind: "static",
			topologyDigest: hash(topology),
			grantsDigest: hash(grants),
			...(upstream && { source: { campId: source, setId: upstream } }),
			restoreSetId,
		});
		current = active;
		const controller = await openProductionController(
			home,
			tenant,
			credentials,
		);
		if (!controller?.runtime.yardEnrollment)
			throw new Error("No enrolled Yard");
		await runtime.close();
		const opened = await openCdRuntime({
			...options,
			...controller.runtime,
			credentials,
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		runtime = opened.value;
		const { ctx, cd } = runtime;
		const bound = controller.bind(runtime);
		const cutover = controller.cutover;
		if (!cutover) throw new Error("Missing gate");
		const base = {
			v: 1 as const,
			app,
			reason: "Reviewed Yard delivery",
			subjectId: release.id,
		};
		const inspect = parseReleaseActionRequest({
			...base,
			verb: "propose",
			idempotencyKey: "lookup",
			expectedVersion: 0,
			params: { targetId: hash("unselected") },
		});
		if (!inspect) throw new Error("Invalid proposal");
		const subject = await bound.current(inspect, ctx);
		if (!subject) throw new Error("Unreviewable Yard");
		const { planDigest, targetId } = subject;
		const service = createReleaseActionService({
			...bound,
			tenant,
			journal: runtime.store,
			async role(actor) {
				return actor.id === "author"
					? "proposal-agent"
					: actor.id === "approver"
						? "approver"
						: actor.id === "responder"
							? "incident-operator"
							: "executor";
			},
			sources: {
				async inspect() {
					throw new Error("Unexpected source");
				},
			},
			releases: {
				async adopt() {
					throw new Error("Unexpected adoption");
				},
			},
		});
		const act = (
			verb: "approve" | "execute" | "recover",
			actor: string,
			id: string,
		) =>
			service.dispatch(
				{
					...base,
					verb,
					idempotencyKey: id + active.generation,
					expectedVersion: verb === "approve" ? 1 : 2,
					params: { planDigest },
				},
				{ ...ctx, principal: { kind: "user", id: actor } },
			);
		const proposed = await service.dispatch(
			{
				...base,
				verb: "propose",
				idempotencyKey: "proposal" + active.generation,
				expectedVersion: 0,
				params: { targetId },
			},
			{ ...ctx, principal: { kind: "user", id: "author" } },
		);
		expect(proposed.reason).toBe("ACCEPTED");
		expect((await act("approve", "approver", "approval")).reason).toBe(
			"ACCEPTED",
		);
		const projection = await projectReleaseUpgrade({
			tenant,
			store: runtime.store,
			async resolve(freight) {
				const v = recorded.find((r) => r.freightId === freight.freightId);
				if (v)
					return {
						release: toJsonString(ReleaseRecordSchema, v.release),
						memberKey: key,
						evidenceDigest: v.proof,
					};
			},
			async verifyNormalized(r, k) {
				return (await stageReleaseApplication(runtime, releaseId(r), k)).ok;
			},
		});
		if (!projection.ok) throw new Error("Bad checkpoint");
		const { camps, freight, holds } = projection.value;
		const capability = restoreSetId ? "restore" : "deploy";
		const cohort = { tenant, app, targetId, capability };
		const { expiresAt } = active;
		active.gate = {
			legacyDigest: planIdentity({ camps, freight, holds }),
			approvals: hash("approvals"),
			retention: hash("retention"),
			recovery: hash("recovery"),
			observedRevision: prior,
			expectedRevision: prior,
			generation: 1,
			version: 0,
			approvedAt: clock,
			expiresAt,
			allowed: true,
			credentialsReady: true,
			writers: [{ version: 2, drained: false }],
			administrator: admin.id,
		};
		const operator = { ...ctx, principal: admin };
		const lane = targetId + capability;
		const update = versions.get(lane);
		if (update) {
			active.gate.version = update;
			const approval = hash("stop" + active.generation);
			active.gate.change = {
				mode: "stopped",
				approval,
				proposer: hash("a"),
				approver: hash("b"),
				approvedAt: clock,
				expiresAt,
			};
			const stop = await cutover.administer(
				{ cohort, version: update, approval, action: "stop" },
				operator,
			);
			expect(stop).toMatchObject({ ok: true });
			active.gate.version++;
			clock++;
			active.gate.approvedAt = clock;
		}
		const viewed = await cutover.administer(
			{ cohort, action: "compare", version: active.gate.version },
			operator,
		);
		if (
			!viewed.ok ||
			!("comparison" in viewed.value) ||
			!viewed.value.comparison
		)
			throw new Error(JSON.stringify(viewed));
		const { comparison } = viewed.value;
		for (const mode of update
			? (["enabled"] as const)
			: (["shadow", "enabled"] as const)) {
			const approval = hash(mode + targetId + active.generation);
			const version = active.gate.version;
			active.gate.change = {
				mode,
				comparison,
				approval,
				proposer: hash("a"),
				approver: hash("b"),
				approvedAt: clock,
				expiresAt,
			};
			const changed = await cutover.administer(
				{
					cohort,
					version,
					approval,
					comparison,
					action: update ? "resume" : mode === "shadow" ? "shadow" : "enable",
				},
				operator,
			);
			expect(changed, JSON.stringify(changed)).toMatchObject({ ok: true });
			active.gate.version++;
		}
		versions.set(lane, active.gate.version);
		const loaded =
			await controller.runtime.yardEnrollment.importModule(topologyPath);
		if (
			!Array.isArray(loaded.writes) ||
			!isJsonObject(loaded.state) ||
			!(loaded.fault instanceof Function)
		)
			throw new Error("Missing fixture");
		const read = () => cd.desired.current(campId);
		return {
			act,
			read,
			writes: loaded.writes,
			state: loaded.state,
			fault: loaded.fault,
			subject: () => bound.current(inspect, ctx),
		};
	}
	const first = await prepare(one, source, "none");
	const submit = await first.act("execute", "executor", "ship");
	expect(submit.reason).toBe("ACCEPTED");
	expect(await first.act("execute", "executor", "ship")).toEqual(submit);
	const staged = await first.read();
	if (!staged) throw new Error("Missing source");
	expect(staged.freightId).toBe(one.freightId);
	expect(first.writes).toMatchObject([
		{ physicalId: "north-api", files: ["image.ref"], image: one.image },
		{ physicalId: "north-web", files: ["index.html"] },
	]);
	clock += CD_DEFAULTS.verificationWindowMs;
	expect((await first.act("execute", "executor", "verify")).reason).toBe(
		"ACCEPTED",
	);
	expect((await runtime.cd.promotions.list({ campId: source }))[0]?.state).toBe(
		PromotionState.PROMOTED,
	);
	const second = await prepare(one, live, "none", staged.setId);
	await writeFile(grantPath, grants.replace("shop-link", "wrong"));
	expect((await second.act("execute", "executor", "grant")).reason).not.toBe(
		"ACCEPTED",
	);
	await writeFile(grantPath, grants);
	await writeFile(topologyPath, topology + "\n");
	expect((await second.act("execute", "executor", "module")).reason).not.toBe(
		"ACCEPTED",
	);
	await writeFile(topologyPath, topology);
	second.fault("substitute", true);
	expect((await second.act("execute", "executor", "binding")).reason).not.toBe(
		"ACCEPTED",
	);
	second.fault("substitute", false);
	roles.delete("approver");
	expect((await second.act("execute", "executor", "revoked")).reason).not.toBe(
		"ACCEPTED",
	);
	roles.set("approver", "approver");
	expect(await second.read()).toBeUndefined();
	expect(second.writes).toHaveLength(2);
	expect((await second.act("execute", "executor", "ship")).reason).toBe(
		"ACCEPTED",
	);
	const target = await second.read();
	if (!target) throw new Error("Missing target");
	expect(target.freightId).toBe(staged.freightId);
	expect(second.writes).toMatchObject([
		{},
		{},
		{ physicalId: "south-api", image: one.image, freight: one.freightId },
		{ physicalId: "south-web", freight: one.freightId },
	]);
	const { resources } = (await runtime.cd.desired.resolved(target)).plan;
	expect(resources).toMatchObject([
		{
			name: "api",
			productId: "oak.container/v1",
			realizationParameters: {
				yardSource: { setId: staged.setId, productId: "jade.container/v1" },
			},
		},
		{
			name: "application",
			productId: "oak.web/v1",
			realizationParameters: {
				yardSource: { setId: staged.setId, productId: "jade.web/v1" },
			},
		},
	]);
	for (const row of resources) {
		const trail = await readYardTrail(runtime.cd.scope.base, target, row.name);
		expect(trail).toMatchObject([
			{ type: "trail.Planned" },
			{ type: "trail.Validated" },
		]);
	}
	clock += CD_DEFAULTS.verificationWindowMs;
	expect((await second.act("execute", "executor", "verify")).reason).toBe(
		"ACCEPTED",
	);
	expect(second.writes).toHaveLength(4);
	const newer = await prepare(two, live, target.setId);
	expect((await newer.act("execute", "executor", "update")).reason).toBe(
		"ACCEPTED",
	);
	const latest = await newer.read();
	if (!latest) throw new Error("Missing successor");
	expect(latest.predecessorSetId).toBe(target.setId);
	expect(newer.writes).toHaveLength(6);
	const recovery = await prepare(
		one,
		live,
		latest.setId,
		undefined,
		target.setId,
	);
	expect(
		(await recovery.act("execute", "executor", "unauthorized")).reason,
	).not.toBe("ACCEPTED");
	expect(
		(await recovery.act("recover", "executor", "wrongrole")).reason,
	).not.toBe("ACCEPTED");
	expect(recovery.writes).toHaveLength(6);
	expect((await recovery.act("recover", "responder", "restore")).reason).toBe(
		"ACCEPTED",
	);
	const restored = await recovery.read();
	expect(restored).toMatchObject({
		origin: SetOrigin.ROLLBACK,
		freightId: one.freightId,
		planHash: target.planHash,
		predecessorSetId: latest.setId,
	});
	expect(recovery.writes.slice(-2)).toMatchObject([
		{ physicalId: "south-api", image: one.image },
		{ physicalId: "south-web", freight: one.freightId },
	]);
	recovery.fault("mismatch", true);
	expect((await recovery.act("recover", "responder", "drift")).reason).not.toBe(
		"ACCEPTED",
	);
	expect(recovery.writes).toHaveLength(8);
	expect(recovery.state.builds).toBe(0);
	recovery.fault("mismatch", false);
	if (!restored) throw new Error("No restored Set");
	const stale = await prepare(one, live, restored.setId, staged.setId);
	expect(await stale.subject()).toBeDefined();
	const another = await openCdRuntime({
		...options,
		env: { ...options.env, HOBO_CD_APPLICATION_TARGETS: grantPath },
		topologyFiles: [topologyPath],
		store: runtime.store,
	});
	if (!another.ok) throw new Error(JSON.stringify(another.reasons));
	try {
		const { cd, ctx } = another.value;
		const changed = await cd.promotions.promote(
			{
				freightId: two.freightId,
				targets: [source],
				idempotencyKey: "another-owner-deployment",
			},
			ctx,
		);
		expect(changed.ok).toBe(true);
		await cd.promotions.tick(ctx);
		expect(await cd.desired.current(source)).toMatchObject({
			freightId: two.freightId,
		});
	} finally {
		await another.value.close();
	}
	expect(await stale.subject()).toBeUndefined();
	expect((await stale.act("execute", "executor", "stale")).reason).not.toBe(
		"ACCEPTED",
	);
	expect(stale.writes).toHaveLength(8);
	expect((await stale.read())?.setId).toBe(restored.setId);
}, 90000);
