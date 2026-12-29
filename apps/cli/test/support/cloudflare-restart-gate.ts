import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseManifest } from "@hobo/bindles";
import {
	CLOUDFLARE_MAX_RESPONSE_BYTES,
	CLOUDFLARE_MAX_TIMEOUT_MS,
	CLOUDFLARE_WORKERS_PRODUCT_ID,
	cloudflareApiUrl,
	cloudflareResolverRegistry,
	createCloudflareProvider,
	guardedCloudflareTransport,
} from "@hobo/cloud-cloudflare";
import { createYardClient, type YardSession } from "@hobo/commands";
import {
	evaluateGatekeeper,
	type PolicyPack,
	type PolicyRule,
} from "@hobo/contracts";
import {
	collectStream,
	createInProcessCredentialBroker,
	createInProcessExecutor,
	createRegistryFromProviders,
} from "@hobo/control-plane";
import {
	createResolverRegistry,
	type HttpTransport,
	parseResolveRequest,
	type ResolveRequest,
	ResolverError,
	type ResourceResolver,
} from "@hobo/core";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	createManualClock,
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "../../src/json.js";
import { toRegistrableProvider } from "../../src/platform/compose.js";
import {
	createResolverBackedIacProvider,
	deploymentOwner,
} from "../../src/resolver-iac-provider.js";

export const ACCOUNT_SETTING = "HOBO_CLOUDFLARE_RESTART_LIVE_ACCOUNT_ID";

const CREDENTIAL_REF = "hobo-token://cloudflare/api-token";
const POLL_MS = 5_000;
const SERVING_DEADLINE_MS = 60_000;
const PROPAGATION_MS = 30_000;
const CLEANUP_DEADLINE_MS = 600_000;
const UNCONFIRMED_DEPLOY_ROUNDS = 6;
const WORKER_NAME = /^hobo-live-gate-[0-9a-f]{8}$/u;
const POLICY_DECIDED = "policy.Decided";

export class GateFailure extends Error {}
class GateRefusal extends GateFailure {}

export interface PolicyRecord {
	readonly decision: string;
	readonly reasons: readonly string[];
	readonly policyIds: readonly string[];
	readonly inputHash: string;
}

export interface DeployedRevision {
	readonly worker: string;
	readonly artifactDigest: string;
	readonly versionId: string;
}

export interface YardDeployment extends DeployedRevision {
	readonly deploymentId: string;
	readonly planHash: string;
}

export interface RestartReceipt {
	readonly schema: "hobo.cloudflare-restart-receipt/v1";
	readonly outcome: "passed" | "failed" | "refused";
	readonly run: string;
	readonly worker: string;
	readonly startedAt: string;
	readonly finishedAt: string;
	readonly policy?: PolicyRecord;
	readonly first?: YardDeployment;
	readonly restarted?: YardDeployment;
	readonly readback?: DeployedRevision;
	readonly failure?: string;
	readonly cleanup?: Cleanup;
}

interface Cleanup {
	readonly confirmedAbsent: boolean;
	readonly removedBy: "yard" | "gate";
	readonly failure?: string;
}

export interface GateInput {
	readonly run: string;
	readonly dataDir: string;
	readonly accountId: string | undefined;
	readonly credential: (scope: string) => Promise<string>;
	readonly policyPack?: PolicyPack;
}

export interface GateDeps {
	readonly transport: HttpTransport;
	readonly openStore?: (dataDir: string) => RuntimeLocalEventStore;
	readonly sleep: (ms: number) => Promise<void>;
	readonly now: () => number;
}

export function gateWorkerName(run: string): string {
	return `hobo-live-gate-${run}`;
}

function gateArtifact(run: string) {
	const script = `export default { fetch: () => new Response("hobo restart gate ${run}") };\n`;
	return {
		script,
		digest: `sha256:${createHash("sha256").update(script).digest("hex")}`,
	};
}

const disposableWorkerOnly: PolicyRule = {
	id: "restart-gate/disposable-worker-only",
	when: () => true,
	decide: ({ action, resource, context }) =>
		action === "deploy" &&
		resource.kind === "cloudflare-worker" &&
		WORKER_NAME.test(resource.id) &&
		context?.public === false
			? { effect: "allow", reason: "a private Worker made for this run only" }
			: {
					effect: "deny",
					reason: "the gate deploys only its own private, disposable Worker",
				},
};

const GATE_POLICY: PolicyPack = {
	id: "hobo.restart-gate",
	version: "1.0.0",
	rules: [disposableWorkerOnly],
};

function describeFailure(error: Error): string {
	if (error instanceof GateFailure) return error.message;
	return `unexpected failure (${error instanceof ResolverError ? error.code : error.name})`;
}

function strings(value: JsonValue | undefined): readonly string[] {
	return isJsonArray(value) ? value.filter(isJsonString) : [];
}

function objectAt(record: JsonObject, key: string): JsonObject {
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	return isJsonObject(value) ? value : {};
}

function textAt(record: JsonObject, key: string, what: string): string {
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	if (!isJsonString(value) || value === "")
		throw new GateFailure(`${what} is missing`);
	return value;
}

function workerNamed(physicalId: string): string {
	return physicalId.slice(physicalId.lastIndexOf("/") + 1);
}

export function connectCloudflare(input: {
	readonly run: string;
	readonly accountId: string;
	readonly token: string;
	readonly transport: HttpTransport;
}) {
	const { run, accountId, token } = input;
	const worker = gateWorkerName(run);
	const { script } = gateArtifact(run);
	const workerUrl = cloudflareApiUrl(
		`/accounts/${encodeURIComponent(accountId)}/workers/scripts/${worker}`,
	);
	const marker = {
		type: "plain_text",
		name: "HOBO_RESTART_GATE",
		text: randomUUID(),
	};
	let writes = 0;
	const transport = guardedCloudflareTransport(async (request) => {
		if (request.method === "DELETE") {
			if (request.url !== workerUrl)
				throw new GateFailure("the deletion names a different Worker");
			const response = await get("/settings");
			if (response.status === 404) return response;
			if (response.status !== 200)
				throw new GateFailure(
					`Cloudflare answered ${response.status} for the Worker`,
				);
			const envelope = parseJsonObject(response.body);
			const { bindings } = objectAt(envelope, "result");
			if (envelope.success !== true || !isDeepStrictEqual(bindings, [marker]))
				throw new GateFailure("the Worker does not carry this run's marker");
		}
		if (request.method !== "GET") writes += 1;
		const response = await input.transport(request);
		if (
			request.method === "DELETE" &&
			response.status !== 200 &&
			response.status !== 404
		)
			throw new GateFailure(
				`Cloudflare answered ${response.status} to the deletion`,
			);
		return response;
	});
	const workers = cloudflareResolverRegistry({
		accountId,
		resolveCredential: async (ref) => {
			if (ref !== CREDENTIAL_REF)
				throw new GateFailure("the gate holds no such credential");
			return token;
		},
	}).get(CLOUDFLARE_WORKERS_PRODUCT_ID);
	if (workers?.read === undefined)
		throw new GateFailure("Cloudflare Workers has no resolver with a read");
	const readWorker = workers.read.bind(workers);
	const withArtifact = (request: ResolveRequest): ResolveRequest => ({
		...request,
		desired: {
			...request.desired,
			script,
			compatibilityDate: "2025-01-01",
			bindings: [marker],
			workersDev: false,
		},
	});
	const resolver: ResourceResolver = {
		providerId: workers.providerId,
		productId: workers.productId,
		reconcile: (request, via) => workers.reconcile(withArtifact(request), via),
		read: (request, via) => readWorker(withArtifact(request), via),
		delete: (request, via) => workers.delete(withArtifact(request), via),
	};
	const own = parseResolveRequest({
		owner: deploymentOwner("restart-gate", `restart-gate-${run}`),
		ref: {
			slot: "service",
			productId: CLOUDFLARE_WORKERS_PRODUCT_ID,
			logicalId: worker,
		},
		desired: {},
		credentialRef: CREDENTIAL_REF,
	});

	const get = (part: string) =>
		transport({
			method: "GET",
			url: `${workerUrl}${part}`,
			headers: { authorization: `Bearer ${token}` },
			timeoutMs: CLOUDFLARE_MAX_TIMEOUT_MS,
			maxResponseBytes: CLOUDFLARE_MAX_RESPONSE_BYTES,
		});

	async function exists(): Promise<boolean> {
		const { status } = await get("/settings");
		if (status !== 200 && status !== 404)
			throw new GateFailure(`Cloudflare answered ${status} for the Worker`);
		return status === 200;
	}

	async function servingVersion(): Promise<string | undefined> {
		const response = await get("/deployments");
		if (response.status !== 200) return undefined;
		const { deployments } = objectAt(parseJsonObject(response.body), "result");
		const latest = isJsonArray(deployments) ? deployments[0] : undefined;
		const versions = isJsonObject(latest) ? latest.versions : undefined;
		const only =
			isJsonArray(versions) && versions.length === 1 ? versions[0] : undefined;
		return isJsonObject(only) && isJsonString(only.version_id)
			? only.version_id
			: undefined;
	}

	return {
		worker,
		transport,
		registry: createResolverRegistry([resolver]),
		writes: () => writes,
		exists,
		servingVersion,
		read: async () => await resolver.read?.(own, transport),
		remove: () => resolver.delete(own, transport),
	};
}

export type GateCloudflare = ReturnType<typeof connectCloudflare>;

export function openGateYard(
	cloudflare: GateCloudflare,
	run: string,
	store: RuntimeLocalEventStore,
) {
	const { worker } = cloudflare;
	const { digest } = gateArtifact(run);
	const deploymentId = `restart-gate-${run}`;
	const policyStream = `policy:${deploymentId}`;
	const session: YardSession = {
		tenant: "restart-gate",
		principal: { kind: "user", id: "operator" },
		token: "local-session",
		issuedAt: new Date(0).toISOString(),
	};
	const bindle = parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasm", version: "1" },
		resources: {
			[worker]: {
				type: "component.v1",
				image: `oci://hobo.invalid/restart-gate@${digest}`,
				runtime: "wasm",
				exports: ["wasi:http/incoming-handler"],
			},
		},
	});
	const client = createYardClient({
		deployment: { kind: "cloud" },
		store,
		actorHost: createInMemoryActorHost(),
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: createResolverBackedIacProvider({
				store,
				registry: cloudflare.registry,
				transport: cloudflare.transport,
				credentialRef: CREDENTIAL_REF,
			}),
		}),
		registry: createRegistryFromProviders([
			toRegistrableProvider(createCloudflareProvider()),
		]),
	});

	async function newest(stream: string, type: string): Promise<JsonObject> {
		const event = (await collectStream(store, stream))
			.filter((candidate) => candidate.type === type)
			.at(-1);
		if (!isJsonObject(event?.data))
			throw new GateFailure(`the Yard journal has no ${type} fact`);
		return event.data;
	}

	async function journaledPolicy(): Promise<PolicyRecord> {
		const fact = await newest(policyStream, POLICY_DECIDED);
		return {
			decision: textAt(fact, "decision", "the journaled policy decision"),
			reasons: strings(fact.reasons),
			policyIds: strings(fact.policyIds),
			inputHash: textAt(fact, "inputHash", "the journaled policy input"),
		};
	}

	return {
		async decide(policyPack: PolicyPack): Promise<PolicyRecord> {
			const verdict = evaluateGatekeeper({
				request: {
					subject: session.principal,
					action: "deploy",
					resource: { kind: "cloudflare-worker", id: worker },
					phase: "plan",
					context: { target: worker, artifactDigest: digest, public: false },
				},
				deployedState: { contracts: [] },
				candidate: {
					plan: { objective: "deploy", resources: [] },
					contracts: [],
				},
				policyPack,
				costQuota: {
					quota: "disposable-workers",
					used: 0,
					requested: 1,
					limit: 1,
				},
			});
			const decided = objectAt(verdict.policyDecided, "data");
			const evidence = objectAt(decided, "evidence");
			const reasons = [
				textAt(decided, "reason", "the policy reason"),
				...verdict.reasons.map(({ code }) => code),
			];
			await store.append(
				policyStream,
				[
					{
						type: POLICY_DECIDED,
						data: {
							decision: verdict.decision,
							reasons,
							policyIds: strings(evidence.policyIds),
							inputHash: textAt(evidence, "inputHash", "the policy input"),
						},
					},
				],
				{ expectedSeq: 0, actor: session.principal, tenant: session.tenant },
			);
			return await journaledPolicy();
		},
		journaledPolicy,
		async journaledDeployment() {
			const stream = `deployment:${deploymentId}`;
			const planned = await newest(stream, "deployment.Planned");
			const provisioned = await newest(stream, "resource.Provisioned");
			const outputs = objectAt(provisioned, "outputs");
			return {
				deploymentId,
				planHash: textAt(planned, "planHash", "the journaled plan hash"),
				worker: workerNamed(
					textAt(
						outputs,
						"hobo.resolver.physicalId",
						"the journaled Worker identity",
					),
				),
				artifactDigest: textAt(
					outputs,
					"artifactDigest",
					"the journaled artifact digest",
				),
			};
		},
		up: () => client.up(bindle, { deploymentId, session }),
		down: () => client.down(bindle, { deploymentId, session }),
	};
}

export async function runCloudflareRestartGate(
	input: GateInput,
	deps: GateDeps,
): Promise<RestartReceipt> {
	const { run, accountId } = input;
	const { now } = deps;
	const worker = gateWorkerName(run);
	const startedAt = new Date(now()).toISOString();
	const receipt = (
		outcome: RestartReceipt["outcome"],
		rest: Partial<RestartReceipt>,
	): RestartReceipt => ({
		schema: "hobo.cloudflare-restart-receipt/v1",
		outcome,
		run,
		worker,
		startedAt,
		finishedAt: new Date(now()).toISOString(),
		...rest,
	});
	if (!accountId)
		return receipt("refused", { failure: `${ACCOUNT_SETTING} is not set` });
	const token = await input
		.credential(`cloudflare://accounts/${accountId}`)
		.catch(() => "");
	if (!token)
		return receipt("refused", {
			failure: "the owner's store session gave no Cloudflare token",
		});

	const cloudflare = connectCloudflare({
		run,
		accountId,
		token,
		transport: deps.transport,
	});
	const openStore =
		deps.openStore ??
		((dataDir: string) =>
			createRuntimeLocalEventStore({ dataDir, clock: createManualClock() }));
	const steps: {
		-readonly [Key in keyof RestartReceipt]?: RestartReceipt[Key];
	} = {};
	let store: RuntimeLocalEventStore | undefined;
	const reopen = () => {
		store?.close();
		store = undefined;
		store = openStore(input.dataDir);
		return openGateYard(cloudflare, run, store);
	};
	let mayExist = false;
	let deployed = false;
	let outcome: RestartReceipt["outcome"] = "failed";
	try {
		let yard = reopen();
		steps.policy = await yard.decide(input.policyPack ?? GATE_POLICY);
		if (steps.policy.decision !== "allow")
			throw new GateRefusal(
				`policy answered ${steps.policy.decision}, so nothing was deployed`,
			);
		if (await cloudflare.exists())
			throw new GateRefusal(
				"a Worker with this run's name already exists, so nothing was deployed or deleted",
			);
		mayExist = true;
		await requireDeployed(yard, "first");
		deployed = true;
		steps.first = {
			...(await yard.journaledDeployment()),
			versionId: await waitForVersion(cloudflare, deps),
		};
		if (steps.first.artifactDigest !== gateArtifact(run).digest)
			throw new GateFailure(
				"Cloudflare holds something other than the artifact policy allowed",
			);
		const writes = cloudflare.writes();

		yard = reopen();
		if (!isDeepStrictEqual(await yard.journaledPolicy(), steps.policy))
			throw new GateFailure("the policy decision changed across the restart");
		await requireDeployed(yard, "restarted");
		steps.restarted = {
			...(await yard.journaledDeployment()),
			versionId: await waitForVersion(cloudflare, deps),
		};
		if (cloudflare.writes() !== writes)
			throw new GateFailure("the restarted Yard wrote to Cloudflare again");
		if (!isDeepStrictEqual(steps.restarted, steps.first))
			throw new GateFailure(
				"the deployment identity or revision changed across the restart",
			);
		steps.readback = await readBack(cloudflare, deps);
		const { artifactDigest, versionId } = steps.first;
		if (
			!isDeepStrictEqual(steps.readback, { worker, artifactDigest, versionId })
		)
			throw new GateFailure(
				"Cloudflare serves something other than the journaled deployment",
			);
		outcome = "passed";
	} catch (error) {
		steps.failure = describeFailure(error as Error);
		if (error instanceof GateRefusal) outcome = "refused";
	}
	if (mayExist) {
		steps.cleanup = await cleanUp(
			cloudflare,
			store && openGateYard(cloudflare, run, store),
			deployed,
			deps,
		);
		if (!steps.cleanup.confirmedAbsent || steps.cleanup.removedBy !== "yard")
			outcome = "failed";
	}
	store?.close();
	return receipt(outcome, steps);
}

async function requireDeployed(
	yard: ReturnType<typeof openGateYard>,
	which: string,
): Promise<void> {
	const { status } = await yard.up();
	if (status !== "deployed")
		throw new GateFailure(`the ${which} Yard ended ${status}, not deployed`);
}

async function waitForVersion(
	cloudflare: GateCloudflare,
	{ now, sleep }: GateDeps,
): Promise<string> {
	const deadline = now() + SERVING_DEADLINE_MS;
	for (;;) {
		const version = await cloudflare.servingVersion().catch(() => undefined);
		if (version !== undefined) return version;
		if (now() >= deadline)
			throw new GateFailure("Cloudflare reported no single serving version");
		await sleep(POLL_MS);
	}
}

async function readBack(
	cloudflare: GateCloudflare,
	deps: GateDeps,
): Promise<DeployedRevision> {
	const observed = await cloudflare.read();
	if (observed === undefined)
		throw new GateFailure("Cloudflare no longer has the Worker");
	const digest = observed.outputs.artifactDigest;
	if (!isJsonString(digest) || observed.outputs.ready !== true)
		throw new GateFailure("Cloudflare does not report the Worker as ready");
	return {
		worker: workerNamed(observed.physicalId),
		artifactDigest: digest,
		versionId: await waitForVersion(cloudflare, deps),
	};
}

async function cleanUp(
	cloudflare: GateCloudflare,
	yard: ReturnType<typeof openGateYard> | undefined,
	deployed: boolean,
	{ now, sleep }: GateDeps,
): Promise<Cleanup> {
	const quietRounds = deployed ? 1 : UNCONFIRMED_DEPLOY_ROUNDS;
	const deadline = now() + CLEANUP_DEADLINE_MS;
	const tornDown = await yard
		?.down()
		.then(({ status }) => status === "destroyed")
		.catch(() => false);
	const settled = now() + (tornDown ? PROPAGATION_MS : 0);
	let removedBy: Cleanup["removedBy"] = tornDown ? "yard" : "gate";
	let quiet = 0;
	for (;;) {
		let failure = "the Worker still exists";
		try {
			if (!(await cloudflare.exists())) quiet += 1;
			else {
				quiet = 0;
				if (now() >= settled) {
					removedBy = "gate";
					await cloudflare.remove();
				}
			}
		} catch (error) {
			quiet = 0;
			failure = describeFailure(error as Error);
		}
		if (quiet === quietRounds) return { confirmedAbsent: true, removedBy };
		if (now() >= deadline)
			return { confirmedAbsent: false, removedBy, failure };
		await sleep(POLL_MS);
	}
}

export function gateEvidence(
	receipt: RestartReceipt,
	withheld: readonly (string | undefined)[],
): string {
	const recorded = `${JSON.stringify(receipt, null, "\t")}\n`;
	if (withheld.some((value) => value && recorded.includes(value)))
		throw new GateFailure("the evidence would carry a withheld value");
	return recorded;
}
