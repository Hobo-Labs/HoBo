import { createSecretKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { create, toJsonString } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	BuildOrigin,
	CD_DEFAULTS,
	ReleaseRecordSchema,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	parseRelease,
	ReleaseBindingRecordSchema,
	releaseId,
} from "@hobo/cd-core/builds";
import { projectReleaseUpgrade } from "@hobo/cd-core/compose";
import {
	fileIndexDigest,
	normalizeApplicationRelease,
} from "@hobo/cd-core/ingest";
import { planIdentity } from "@hobo/cd-core/promotion";
import {
	createCdControlApi,
	createReleaseActionHandler,
	createReleaseActionService,
	parseReleaseActionRequest,
} from "@hobo/cd-core/service";
import type { ManagedRelease } from "../../src/_generated/cue/controller/types.js";
import { openProductionController } from "../../src/cd-production-controller.js";
import type { CdReleaseClient } from "../../src/cd-release-session.js";
import {
	type ApplicationSources,
	stageReleaseApplication,
} from "../../src/cd-release-sources.js";
import { type CdRuntime, openCdRuntime } from "../../src/cd-runtime.js";
import { campIdOf } from "../../src/cd-topology.js";
import { isJsonObject } from "../../src/json.js";
import { configuration } from "./cd-production-controller.js";
import { activateYardGate } from "./cd-reviewed-gate.js";
import { reviewedYardClient, type YardRole } from "./cd-reviewed-yard.js";

export const app = "shop";
export const tenant = "local";
export const station = "team";
export const source = campIdOf("north", "staging");
export const live = campIdOf("south", "production");
export const key = "web";
export const hash = (s: string) => sha256Digest(Buffer.from(s));
export function retained(
	version: string,
	fault?: "extra-file" | "wrong-version",
	migrationId?: string,
) {
	const image = `registry.example.test/shop@${hash(version)}`;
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
		...(migrationId && { migrationId }),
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
		["index.html", Buffer.from(`web ${version}`)],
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
	const evidence = Buffer.from(`source evidence ${version}`);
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
const releases = [retained("1.0.0"), retained("2.0.0"), retained("3.0.0")];
const moving = retained("2.1.0", undefined, "orders-move");
const origin = hash("local test repository");
export const sources: ApplicationSources = {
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
		[...releases, moving].some(
			(v) =>
				v.id === releaseId(input.release) &&
				input.bindings[0]?.evidenceRefs[0] === v.proof,
		),
	retention: {
		residency: "west",
		async receipt(id, member) {
			const v = [...releases, moving].find((r) => r.id === id);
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
			const v = [...releases, moving].find((r) => r.id === scope.releaseId);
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
	const { manifest, buildId } = prepared.value;
	const build = await cd.build.record(
		{ manifest, origin: BuildOrigin.SOURCE_DISCOVERY },
		ctx,
	);
	if (!build.ok) throw new Error(JSON.stringify(build.reasons));
	const accepted = await cd.releases.record(
		{
			release: v.release,
			bindings: [
				create(ReleaseBindingRecordSchema, {
					key,
					buildId,
					evidenceRefs: [v.proof],
				}),
			],
			selection: { kind: "manifest", ref: origin },
		},
		ctx,
	);
	if (!accepted.ok) throw new Error(JSON.stringify(accepted.reasons));
	return { ...v, buildId };
}
export type Release = Awaited<ReturnType<typeof record>>;
export const roles = new Map([
	["author", "proposal-agent"],
	["approver", "approver"],
	["executor", "executor"],
	["responder", "incident-operator"],
] as const);

export function yardOptions(home: string, now: () => number) {
	return {
		home,
		cwd: home,
		env: { HOBO_STATION: station },
		simulate: false,
		now,
		applicationSources: sources,
	};
}

export async function retainedYard(
	home: string,
	now: () => number,
	migrating = false,
) {
	const topologyPath = join(home, "release-yard.mjs");
	const grantPath = join(home, "release-yard-grants.json");
	const part = (name: string) =>
		readFile(new URL(`./${name}.mjs`, import.meta.url), "utf8");
	const owned = { mode: 0o600 };
	let topology = await part("cd-production-yard");
	if (migrating) {
		topology += await part("cd-production-yard-migration");
		const { privateKey } = generateKeyPairSync("ed25519");
		await writeFile(
			join(home, "receiver.pem"),
			privateKey.export({ type: "pkcs8", format: "pem" }),
			owned,
		);
	}
	await writeFile(topologyPath, topology, owned);
	await symlink(
		fileURLToPath(new URL("../../node_modules", import.meta.url)),
		join(home, "node_modules"),
		"dir",
	);
	const options = yardOptions(home, now);
	const initial = await openCdRuntime(options);
	if (!initial.ok) throw new Error(JSON.stringify(initial.reasons));
	const runtime = initial.value;
	const recorded: Release[] = [];
	for (const release of [...releases, moving])
		recorded.push(await record(runtime, release));
	const [one, two, three, moved] = recorded;
	if (!one || !two || !three || !moved) throw new Error("Missing releases");
	if (migrating)
		await writeFile(join(home, "migrating-build"), moved.buildId, owned);
	const grants = JSON.stringify(
		[
			["north", "jade", source],
			["south", "oak", live],
		].map(([yard, provider, camp]) => ({
			tenant,
			camp,
			bindle: app,
			allowed: recorded.map((v) => v.buildId),
			delivery: {
				type: "yard",
				yard,
				junction: "shop-link",
				station,
				products: [
					{ resource: "api", productId: `${provider}.container/v1` },
					{ resource: "application", productId: `${provider}.web/v1` },
				],
			},
		})),
	);
	await writeFile(grantPath, grants, owned);
	return {
		home,
		topology,
		topologyPath,
		grants,
		grantPath,
		options,
		runtime,
		recorded,
		one,
		two,
		three,
		moved,
	};
}

export async function shipPastContract(
	fixture: Awaited<ReturnType<typeof retainedYard>>,
	operator: ReturnType<typeof yardOperator>,
	time: { now: number },
) {
	const { one, three, moved, options, grantPath, topologyPath } = fixture;
	await operator.runtime.close();
	const opened = await openCdRuntime({
		...options,
		env: { ...options.env, HOBO_CD_APPLICATION_TARGETS: grantPath },
		topologyFiles: [topologyPath],
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { cd, ctx, conductor } = opened.value;
	operator.runtime = opened.value;
	const ship = async (
		{ buildId }: Release,
		campId: typeof live,
		sourceCampId?: typeof live,
	) => {
		await cd.promotions.promote(
			{
				buildId,
				targets: [campId],
				idempotencyKey: campId + buildId,
				...(sourceCampId && { sourceCampId }),
			},
			ctx,
		);
		await cd.promotions.tick(ctx);
		await cd.rollouts.tick(ctx);
		await conductor([source, live]).reconcileOnce(campId, ctx);
		await cd.inventory.tick(ctx);
		await cd.rollouts.tick(ctx);
		time.now += CD_DEFAULTS.verificationWindowMs;
		await cd.verification.tick(ctx);
		await cd.rollouts.tick(ctx);
		await cd.promotions.tick(ctx);
		const set = await cd.desired.current(campId);
		if (set?.buildId !== buildId) throw new Error("Not shipped");
		return set.setId;
	};
	const before = await ship(one, live);
	await ship(moved, source);
	const migrated = await ship(moved, live, source);
	const latest = await ship(three, live);
	await ship(three, source);
	return { before, migrated, latest, shipNext: () => ship(fixture.two, live) };
}

export function yardCredentials(
	active: () => ManagedRelease | undefined,
	now: () => number,
) {
	return {
		async resolve(ref: string) {
			if (ref === "owner://HOBO_CD_RELEASE_CONTROLLER")
				return { token: JSON.stringify({ v: 1, tenant, active: active() }) };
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
						issuedAt: now(),
						expiresAt: now() + 90000,
					})),
				}),
			};
		},
	};
}

export async function openReviewedYard(
	home: string,
	now: () => number,
	credentials: ReturnType<typeof yardCredentials>,
) {
	const controller = await openProductionController(home, tenant, credentials);
	if (!controller?.runtime.yardEnrollment) throw new Error("No enrolled Yard");
	const opened = await openCdRuntime({
		...yardOptions(home, now),
		...controller.runtime,
		credentials,
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const runtime = opened.value;
	const { ctx, cd } = runtime;
	const bound = controller.bind(runtime);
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
	const origin = "https://acme.example";
	const handler = createReleaseActionHandler(
		service,
		async (request) => {
			const id = request.headers.authorization?.slice(7);
			if (id) return { ...ctx, principal: { kind: "user", id } };
		},
		ctx.now,
	);
	const api = createCdControlApi({
		cd,
		tenant,
		store: runtime.store,
		now: ctx.now,
		releaseReads: {
			cursorKey: createSecretKey(randomBytes(32)),
			async authenticate(req) {
				const id = req.headers.authorization?.slice(7);
				if (!id || ![...roles.keys()].some((actor) => actor === id)) return;
				return {
					apps: [app],
					ctx: { ...ctx, principal: { kind: "user", id } },
				};
			},
		},
	});
	const client = (role: YardRole): CdReleaseClient => ({
		cwd: home,
		env: {},
		credentials: {
			async resolve(ref, scope) {
				if (
					ref !== "owner://HOBO_CD_OPERATOR_SESSION" ||
					scope !== "cd-operator"
				)
					throw new Error("Unscoped client");
				return {
					token: JSON.stringify({
						origin,
						token: role === "proposer" ? "author" : role,
					}),
				};
			},
		},
		async fetch(input, init) {
			const req = new Request(input, init);
			const url = new URL(req.url);
			if (url.origin !== origin) throw new Error("Wrong host");
			const result = await (req.method === "GET" ? api.handle : handler)(
				{
					method: req.method,
					path: url.pathname,
					headers: Object.fromEntries(req.headers.entries()),
					body: new Uint8Array(await req.arrayBuffer()),
				},
				req.signal,
			);
			if (!(result?.body instanceof Uint8Array))
				throw new Error("Invalid response");
			return new Response(new TextDecoder().decode(result.body), result);
		},
	});
	return {
		enrollment: controller.runtime.yardEnrollment,
		controller,
		runtime,
		bound,
		service,
		client,
	};
}

export function yardOperator(
	{
		home,
		topology,
		topologyPath,
		grants,
		recorded,
		runtime: initial,
	}: Awaited<ReturnType<typeof retainedYard>>,
	time: { now: number },
) {
	const operator = { runtime: initial, generation: 0, prepare };
	let current: ManagedRelease | undefined;
	const credentials = yardCredentials(
		() => current,
		() => time.now,
	);
	const versions = new Map<string, number>();
	const admin = { kind: "user" as const, id: "admin" };
	async function prepare(
		release: Release,
		campId: typeof source,
		prior: string,
		upstream?: string,
		restoreSetId?: string,
	) {
		const active = configuration(release.id, release.proof, time.now);
		active.generation = operator.generation++;
		active.expiresAt = time.now + 850000;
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
		await operator.runtime.close();
		const opened = await openReviewedYard(home, () => time.now, credentials);
		operator.runtime = opened.runtime;
		const { controller, enrollment, runtime, bound, service } = opened;
		const { ctx, cd } = runtime;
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
		const client = reviewedYardClient(app, opened.client);
		const preview = {
			releaseId: release.id,
			targetId,
			planDigest,
			recovery: !!restoreSetId,
		};
		if (operator.generation === 1) {
			const untouched = (await cd.desired.current(campId))?.setId;
			const declined = await client
				.review(preview, async () => false)
				.then(
					() => undefined,
					(error: Error) => error.message,
				);
			if (!declined?.includes("trial refused"))
				throw new Error("A declined review was accepted");
			if ((await cd.desired.current(campId))?.setId !== untouched)
				throw new Error("A declined review changed the Camp");
		}
		const reviewed = await client.review(preview, async () => true);
		if (reviewed.proposal === reviewed.approval)
			throw new Error("One operation proposed and approved the plan");
		const projection = await projectReleaseUpgrade({
			tenant,
			store: runtime.store,
			async resolve(build) {
				const v = recorded.find((r) => r.buildId === build.buildId);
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
		const { camps, build, holds } = projection.value;
		const capability = restoreSetId ? "restore" : "deploy";
		const cohort = { tenant, app, targetId, capability };
		const { expiresAt } = active;
		active.gate = {
			legacyDigest: planIdentity({ camps, build, holds }),
			approvals: hash("approvals"),
			retention: hash("retention"),
			recovery: hash("recovery"),
			observedRevision: prior,
			expectedRevision: prior,
			generation: 1,
			version: 0,
			approvedAt: time.now,
			expiresAt,
			allowed: true,
			credentialsReady: true,
			writers: [{ version: 2, drained: false }],
			administrator: admin.id,
		};
		const administrator = { ...ctx, principal: admin };
		const lane = targetId + capability;
		const gate = active.gate;
		const next = await activateYardGate(
			cutover,
			cohort,
			versions.get(lane) ?? 0,
			async () => administrator,
			async ({ action, version, comparison }) => {
				gate.version = version;
				if (action === "compare" || action === "worker") {
					gate.approvedAt = ++time.now;
					return;
				}
				const mode =
					action === "stop"
						? "stopped"
						: action === "shadow"
							? "shadow"
							: "enabled";
				const approval = hash(mode + targetId + active.generation);
				gate.change = {
					mode,
					approval,
					...(comparison && { comparison }),
					proposer: hash("a"),
					approver: hash("b"),
					approvedAt: time.now,
					expiresAt,
				};
				return approval;
			},
		);
		versions.set(lane, next);
		const loaded = await enrollment.importModule(topologyPath);
		if (
			!Array.isArray(loaded.writes) ||
			!isJsonObject(loaded.state) ||
			!(loaded.fault instanceof Function)
		)
			throw new Error("Missing fixture");
		const read = () => cd.desired.current(campId);
		return {
			act,
			active,
			planDigest,
			reviewed,
			read,
			writes: loaded.writes,
			state: loaded.state,
			fault: loaded.fault,
			subject: () => bound.current(inspect, ctx),
		};
	}
	return operator;
}
