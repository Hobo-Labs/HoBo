import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
	type CampId,
	PromotionState,
	ReconcileStatus,
	type SetRecord,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { machineRunner, whichOnPath } from "@hobo/ci";
import { createBoundedFetchTransport } from "@hobo-labs/core";
import { KUBERNETES_DEPLOYMENT_PRODUCT_ID } from "@hobo-labs/platform-sdk/providers/kubernetes";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { packageApplication, readApplication } from "../src/cd-application.js";
import { applicationGrant } from "../src/cd-application-target.js";
import { defaultModuleImporter } from "../src/cd-delivery-module.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import { yardArtifact } from "../src/cd-yard-release.js";
import { type JsonObject, parseJsonObject } from "../src/json.js";
import {
	createOwnerStoreSessions,
	ownerChannelSignIn,
} from "../src/owner-store-session.js";

const operator = process.env.HOBO_CD_LIVE_YARD_TRIAL;
const identifier = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const file = identifier.refine(isAbsolute);
const endpoint = z.object({
	yard: identifier,
	environment: identifier,
	provider: identifier,
	productId: identifier,
	binding: identifier,
});
const release = z.object({
	application: file,
	manifest: file,
	config: file,
	markerDigest: digest,
});
const inventory = z.object({
	clusterHost: digest,
	engineHost: digest,
	engineKind: z.literal("bare-metal"),
	namespace: identifier,
	competing: digest,
	activeRevisions: z.int().nonnegative(),
	kubernetesWrites: z.int().nonnegative(),
	nativeWrites: z.int().nonnegative(),
	builds: z.literal(0),
	installs: z.literal(0),
	repackages: z.literal(0),
});
const observed = z.object({
	host: digest,
	physicalId: identifier,
	imageId: digest,
	manifestDigest: digest,
	servingUrl: z.url(),
	ready: z.literal(true),
	deployment: z
		.object({
			namespace: identifier,
			generation: z.int().positive(),
			observedGeneration: z.int().positive(),
			replicas: z.int().positive(),
			readyReplicas: z.int().positive(),
			updatedReplicas: z.int().positive(),
		})
		.optional(),
});
const trialSchema = z.object({
	consent: z.literal("isolated-mixed-yard-promotion-and-rollback"),
	tenant: identifier,
	station: identifier,
	junction: identifier,
	bindle: identifier,
	topology: file,
	grants: file,
	kubernetes: endpoint.extend({
		productId: z.literal(KUBERNETES_DEPLOYMENT_PRODUCT_ID),
		namespace: identifier,
	}),
	native: endpoint,
	releases: z.tuple([release, release]),
	inventory: z.custom<() => Promise<JsonObject>>((v) => v instanceof Function),
	inspect: z.custom<(camp: CampId, physicalId: string) => Promise<JsonObject>>(
		(v) => v instanceof Function,
	),
	verifySignature: z.custom<(image: string) => Promise<boolean>>(
		(v) => v instanceof Function,
	),
	teardown: z.custom<() => Promise<void>>((v) => v instanceof Function),
});
type Trial = z.infer<typeof trialSchema>;

async function record(
	runtime: CdRuntime,
	trial: Trial,
	files: z.infer<typeof release>,
) {
	const { cd, ctx } = runtime;
	const manifest = await packageApplication(
		parseJsonObject(await readFile(files.application, "utf8")),
		files.application,
		cd,
		ctx,
	);
	const app = await readApplication(manifest, cd.artifacts);
	expect(app.spec).toMatchObject({
		bindle: trial.bindle,
		kind: "oci",
		arch: "x64",
		platform: "linux",
	});
	const { image, artifactDigest } = yardArtifact(app);
	if (!image || (await trial.verifySignature(image)) !== true)
		throw new Error("Missing signed OCI release.");
	const bytes = await readFile(files.manifest);
	expect(sha256Digest(bytes)).toBe(artifactDigest);
	const { config } = z
		.object({ config: z.object({ digest }) })
		.parse(parseJsonObject(bytes.toString()));
	const metadata = await readFile(files.config);
	expect(sha256Digest(metadata)).toBe(config.digest);
	const platform = parseJsonObject(metadata.toString());
	expect(platform.os).toBe("linux");
	expect(platform.architecture).toBe("amd64");
	const result = await cd.ingest.manifest({ manifest }, ctx);
	if (!result.ok) throw new Error("CD rejected the qualification package.");
	return {
		freight: result.value.freightId,
		artifactDigest,
		configDigest: config.digest,
		markerDigest: files.markerDigest,
	};
}
type Recorded = Awaited<ReturnType<typeof record>>;
async function command(runtime: CdRuntime, args: string[], flags: JsonObject) {
	const result = await runCdDeploySubcommand(runtime.host, args, {
		...flags,
		format: "json",
	});
	if (!result.ok)
		throw new Error(`CD qualification command failed: ${result.code}`);
	return result.data;
}

async function checkServing(
	trial: Trial,
	first: z.infer<typeof inventory>,
	camp: CampId,
	kube: boolean,
	physicalId: string,
	expected: Recorded,
) {
	const evidence = observed.parse(await trial.inspect(camp, physicalId));
	expect(evidence.host).toBe(kube ? first.clusterHost : first.engineHost);
	expect(evidence.physicalId === physicalId).toBe(true);
	expect(evidence.manifestDigest).toBe(expected.artifactDigest);
	if (kube) {
		const d = evidence.deployment;
		if (!d) throw new Error("Deployment readback missing.");
		expect(d.namespace).toBe(trial.kubernetes.namespace);
		expect(d.generation).toBe(d.observedGeneration);
		expect(d.readyReplicas).toBe(d.replicas);
		expect(d.updatedReplicas).toBe(d.replicas);
		expect([expected.artifactDigest, expected.configDigest]).toContain(
			evidence.imageId,
		);
	} else expect(evidence.imageId).toBe(expected.configDigest);
	const url = new URL(evidence.servingUrl);
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.protocol !== "https:" &&
			!(
				url.protocol === "http:" &&
				["127.0.0.1", "[::1]"].includes(url.hostname)
			))
	)
		throw new Error(
			"A credential-free HTTPS or loopback serving endpoint is required.",
		);
	const http = createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
	const response = await http({
		method: "GET",
		url: url.href,
		headers: { "cache-control": "no-cache" },
		maxResponseBytes: 65536,
		timeoutMs: 10_000,
	});
	expect(response.status).toBe(200);
	expect(sha256Digest(Buffer.from(response.body))).toBe(expected.markerDigest);
	return {
		host: evidence.host,
		imageId: evidence.imageId,
		markerDigest: expected.markerDigest,
		generation: evidence.deployment?.generation,
		readyReplicas: evidence.deployment?.readyReplicas,
	};
}

it.skipIf(operator === undefined)(
	"promotes signed OCI Freight across isolated Kubernetes and bare-metal Yards and rolls back",
	async () => {
		if (!operator || !isAbsolute(operator) || !operator.endsWith(".mjs"))
			throw new Error("An absolute approved trial module path is required.");
		const trial = trialSchema.parse(
			(await defaultModuleImporter(operator)).trial,
		);
		const cwd = dirname(operator);
		const stage = campIdOf(trial.kubernetes.yard, trial.kubernetes.environment);
		const live = campIdOf(trial.native.yard, trial.native.environment);
		expect(trial.kubernetes.yard).not.toBe(trial.native.yard);
		expect(trial.kubernetes.provider).not.toBe(trial.native.provider);
		const snapshot = async () => inventory.parse(await trial.inventory());
		const first = await snapshot();
		expect(first.activeRevisions).toBe(0);
		expect(first.namespace).toBe(trial.kubernetes.namespace);
		expect(first.clusterHost).not.toBe(first.engineHost);
		const audit = async () => {
			const counters = await snapshot();
			expect(counters.clusterHost).toBe(first.clusterHost);
			expect(counters.engineHost).toBe(first.engineHost);
			expect(counters.namespace).toBe(first.namespace);
			expect(counters.competing).toBe(first.competing);
			return counters;
		};
		const sessions = createOwnerStoreSessions({
			signIn: ownerChannelSignIn({
				owner: {
					async openUrl() {
						throw new Error("An existing owner session is required.");
					},
					async captureSecret() {
						return undefined;
					},
					holds() {
						return false;
					},
				},
				deps: { runCommand: machineRunner(), which: whichOnPath },
			}),
		});
		onTestFinished(() => sessions.close());
		expect((await sessions.establish(cwd)).status).toBe("established");
		const home = await mkdtemp(join(tmpdir(), "hobo-live-yard-"));
		onTestFinished(() => rm(home, { recursive: true, force: true }));
		const open = async () => {
			const result = await openCdRuntime({
				home,
				cwd,
				simulate: false,
				credentials: sessions.credentials(cwd),
				topologyFiles: [trial.topology],
				env: {
					HOBO_TENANT: trial.tenant,
					HOBO_STATION: trial.station,
					HOBO_CD_APPLICATION_TARGETS: trial.grants,
				},
			});
			if (!result.ok) throw new Error("Failed to open live Yard topology.");
			return result.value;
		};
		let runtime = await open();
		onTestFinished(() => runtime.close());
		const a = await record(runtime, trial, trial.releases[0]);
		const b = await record(runtime, trial, trial.releases[1]);
		expect(a.artifactDigest).not.toBe(b.artifactDigest);
		expect(a.markerDigest).not.toBe(b.markerDigest);
		for (const target of [trial.kubernetes, trial.native])
			for (const { freight } of [a, b]) {
				const grant = await applicationGrant(
					trial.grants,
					trial.tenant,
					campIdOf(target.yard, target.environment),
					freight,
				);
				expect(grant.bindle).toBe(trial.bindle);
				expect(grant.delivery).toMatchObject({
					type: "yard",
					station: trial.station,
					junction: trial.junction,
					yard: target.yard,
					productId: target.productId,
				});
			}
		const pipeline = "mixed-yard-qualification";
		const policy = {
			strategy: "ROLLOUT_STRATEGY_ALL_AT_ONCE",
			verification: {
				suites: [{ suite: "hobo:observed-revision" }],
				windowMs: "15000",
				requiredObservations: 3,
				failOnNoData: true,
			},
		};
		const file = join(home, "pipeline.json");
		await writeFile(
			file,
			JSON.stringify({
				schemaVersion: "hobo.cd.pipeline/v1",
				name: pipeline,
				bindle: trial.bindle,
				nodes: [
					{
						...policy,
						name: "kubernetes",
						campIds: [stage],
						fromSources: ["origin:manifest"],
					},
					{
						...policy,
						name: "native",
						campIds: [live],
						fromNodes: ["kubernetes"],
					},
				],
			}),
		);
		await command(runtime, ["pipeline", "apply"], { file });
		let conductor = runtime.conductor([stage, live]);
		const reopen = async () => {
			await runtime.close();
			runtime = await open();
			conductor = runtime.conductor([stage, live]);
		};
		const exercise = async (
			camp: CampId,
			expected: Recorded,
			source?: SetRecord,
			restore?: SetRecord,
		) => {
			const kube = camp === stage;
			const { provider, productId, binding, yard } = kube
				? trial.kubernetes
				: trial.native;
			const previous = await runtime.cd.desired.current(camp);
			const before = await audit();
			const pin = {
				station: trial.station,
				junction: trial.junction,
				yard,
				provider,
				productId,
				binding,
				service: trial.bindle,
				freight: expected.freight,
				artifactDigest: expected.artifactDigest,
			};
			if (restore)
				await command(runtime, ["rollback"], {
					camp,
					reason: "Restore the verified release",
					to: restore.setId,
				});
			else
				await command(runtime, ["promote", expected.freight], {
					camp,
					pipeline,
					node: kube ? "kubernetes" : "native",
					...(source && { "source-camp": source.campId }),
				});
			let interrupted = false;
			const { set, physicalId } = await vi.waitUntil(
				async () => {
					const { cd, ctx } = runtime;
					await cd.promotions.tick(ctx);
					await cd.rollouts.tick(ctx);
					const current = await cd.desired.current(camp);
					if (!current || current.setId === previous?.setId) return false;
					expect(current.freightId).toBe(expected.freight);
					const { plan } = await cd.desired.resolved(current);
					expect(plan.resources).toMatchObject([
						{
							provider,
							productId,
							realizationParameters: {
								yardBinding: pin,
								...(source && {
									yardSource: {
										setId: source.setId,
										camp: stage,
										gateDecisionId: source.gateDecisionId,
									},
								}),
							},
						},
					]);
					const report = await conductor.reconcileOnce(camp, ctx);
					if (
						report.status === ReconcileStatus.CONVERGING &&
						!interrupted &&
						kube &&
						expected === b
					) {
						const events = await runtime.host.readYardTrail?.(current);
						if (
							events?.length === 1 &&
							(await audit()).kubernetesWrites === before.kubernetesWrites + 1
						) {
							interrupted = true;
							await reopen();
							return false;
						}
					}
					if (report.status !== ReconcileStatus.CONVERGED) return false;
					await cd.inventory.tick(ctx);
					await cd.verification.tick(ctx);
					await cd.rollouts.tick(ctx);
					await cd.promotions.tick(ctx);
					const [promotion] = await cd.promotions.list({ campId: camp });
					if (!restore && promotion?.state !== PromotionState.PROMOTED)
						return false;
					const [resource] = report.resources;
					if (!resource?.physicalId || !resource.healthy)
						throw new Error("CD observed no healthy resource.");
					return { set: current, physicalId: resource.physicalId };
				},
				{ timeout: 150_000, interval: 2_000 },
			);
			if (kube && expected === b) expect(interrupted).toBe(true);
			const from = source ?? previous;
			const common = {
				setId: set.setId,
				planHash: set.planHash,
				gateDecisionId: set.gateDecisionId,
			};
			const physicalIdHash = sha256Digest(Buffer.from(physicalId));
			const deployed = await audit();
			expect(deployed.kubernetesWrites - before.kubernetesWrites).toBe(
				kube && !restore ? 1 : 0,
			);
			expect(!kube && restore ? [0, 1] : [kube ? 0 : 1]).toContain(
				deployed.nativeWrites - before.nativeWrites,
			);
			const serving = await checkServing(
				trial,
				first,
				camp,
				kube,
				physicalId,
				expected,
			);
			await reopen();
			const replay = await vi.waitUntil(
				async () => {
					const report = await conductor.reconcileOnce(camp, runtime.ctx);
					return report.status === ReconcileStatus.CONVERGED && report;
				},
				{ timeout: 90_000, interval: 2_000 },
			);
			expect(replay.resources[0]?.physicalId === physicalId).toBe(true);
			const logs = await command(runtime, ["logs"], { camp, limit: "1" });
			expect(logs).toMatchObject({
				trails: [
					{
						setId: set.setId,
						events: [
							{
								type: "trail.Planned",
								data: {
									...common,
									to: { ...pin, camp },
									from: from
										? {
												setId: from.setId,
												camp: from.campId,
												freight: from.freightId,
												gateDecisionId: from.gateDecisionId,
											}
										: null,
									...(restore && { origin: "ROLLBACK" }),
								},
							},
							{
								type: "trail.Validated",
								data: {
									...common,
									physicalIdHash,
									artifactDigest: expected.artifactDigest,
								},
							},
						],
					},
				],
			});
			expect(
				await checkServing(trial, first, camp, kube, physicalId, expected),
			).toEqual(serving);
			expect(await audit()).toEqual(deployed);
			process.stdout.write(
				`${JSON.stringify({
					observedAt: new Date().toISOString(),
					...common,
					target: kube ? "kubernetes" : "native",
					source: from?.setId,
					kubernetesWrites: deployed.kubernetesWrites - before.kubernetesWrites,
					nativeWrites: deployed.nativeWrites - before.nativeWrites,
					physicalIdHash,
					...serving,
					manifest: expected.artifactDigest,
					config: expected.configDigest,
					freight: expected.freight,
				})}\n`,
			);
			return set;
		};
		expect(await audit()).toEqual(first);
		onTestFinished(async () => {
			await trial.teardown();
			expect((await audit()).activeRevisions).toBe(0);
		}, 90_000);
		const stageA = await exercise(stage, a);
		const liveA = await exercise(live, a, stageA);
		const stageB = await exercise(stage, b);
		await exercise(live, b, stageB);
		await exercise(live, a, undefined, liveA);
		await exercise(stage, a, undefined, stageA);
	},
	1_800_000,
);
