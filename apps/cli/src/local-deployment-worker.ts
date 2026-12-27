import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { guardLoopbackRequests } from "@hobo/core/loopback";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import {
	type LocalDeploymentLaunch,
	LocalDeploymentLaunchSchema,
	type LocalDeploymentReceipt,
	LocalDeploymentReceiptSchema,
} from "./_generated/composition_pb.js";
import { normalizeComponentHostKind } from "./bare-metal-yard.js";
import type { ClaimRuntime } from "./claim-plane.js";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";
import { credentialProofs } from "./local-container-credentials.js";
import {
	LocalContainerQuarantineError,
	LocalContainerStartError,
} from "./local-container-engine.js";
import type { ContainerDrift } from "./local-container-isolation.js";
import { readLocalControlToken } from "./local-control-token.js";
import {
	clearLocalDeployment,
	LOCAL_DEPLOYMENT_SCHEMA,
} from "./local-deployment.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	localDeploymentSnapshotDirectory,
} from "./local-deployment-fingerprint.js";
import { advancingPhases } from "./local-start-phase.js";
import {
	localTrialState,
	removeEndedTrial,
	stopTrialContainers,
} from "./local-trial.js";
import {
	enforceLocalTrialEnd,
	type LocalTrialEnds,
	settledTrialState,
} from "./local-trial-end.js";
import { staticSiteBindle } from "./static-site-bindle.js";
import { systemClock } from "./system-clock.js";
import { serveProjectOnLocalYard } from "./wasm-host.js";

const token = readLocalControlToken();
let receipt: LocalDeploymentReceipt | undefined;
let closeServe: (() => Promise<void>) | undefined;
let control: Server | undefined;
let closing: Promise<void> | undefined;
let hosting = true;
let containerStart: Promise<unknown> | undefined;
const startup = new AbortController();
const reportPhase = advancingPhases((phase) => tell({ type: "phase", phase }));
let committed = false;
let expiry: ReturnType<typeof setTimeout> | undefined;
let awaitingCommit: ReturnType<typeof setTimeout> | undefined;
let trial: { id: string; ends: LocalTrialEnds } | undefined;
let cancelTrialEnd: (() => void) | undefined;
let cutStartedTrial: (() => Promise<void>) | undefined;
let trialPlace: { projectDir: string; hoboHome: string } | undefined;
let cleaning: Promise<void> | undefined;
let startEnd: ReturnType<typeof setTimeout> | undefined;

function tell(message: JsonObject) {
	if (process.connected)
		process.send?.(message, undefined, undefined, () => undefined);
}

function stop(reason: string): Promise<void> {
	if (closing) return closing;
	closing = (async () => {
		if (awaitingCommit) clearTimeout(awaitingCommit);
		startup.abort();
		await containerStart?.catch(() => undefined);
		await cutStartedTrial?.();
		if (hosting) await closeServe?.();
		hosting = false;
		if (expiry) clearTimeout(expiry);
		cancelTrialEnd?.();
		if (receipt) await clearLocalDeployment(receipt, reason);
	})().catch((error) => {
		closing = undefined;
		throw error;
	});
	return closing;
}

function authorize(value: string | undefined): boolean {
	if (!token || !value) return false;
	const expected = Buffer.from(`Bearer ${token}`);
	const actual = Buffer.from(value);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function isSecretMap(
	value: JsonValue | undefined,
): value is Record<string, string> {
	return isJsonObject(value) && Object.values(value).every(isJsonString);
}

function approvedLocalContainers(
	message: JsonObject,
	launch: LocalDeploymentLaunch,
) {
	const digest = message.localContainerDigest;
	const secrets = message.localContainerSecrets;
	if (digest === undefined && secrets === undefined) return undefined;
	if (
		launch.componentHost !== "oci" ||
		!isJsonString(digest) ||
		!isLocalDeploymentFingerprint(digest) ||
		!isSecretMap(secrets)
	)
		throw new Error("Invalid local container deployment approval");
	return {
		digest,
		projectDir: launch.projectDir,
		workloadDigest: launch.contentFingerprint,
		secrets,
	};
}

async function withTrialStore<T>(
	hoboHome: string,
	use: (runtime: ClaimRuntime) => Promise<T>,
): Promise<T> {
	const store = createRuntimeLocalEventStore({
		dataDir: join(hoboHome, "runtime"),
		clock: systemClock,
	});
	try {
		return await use({ store });
	} finally {
		store.close();
	}
}

const trialState = (projectDir: string, hoboHome: string, id: string) =>
	withTrialStore(hoboHome, (runtime) =>
		localTrialState(runtime, projectDir, id, Date.now()),
	);

function cleanUpTrial(): Promise<void> {
	if (trialPlace === undefined) return Promise.resolve();
	const { projectDir, hoboHome } = trialPlace;
	cleaning ??= withTrialStore(hoboHome, (runtime) =>
		removeEndedTrial({ runtime, projectDir, hoboHome }),
	).catch(() => undefined);
	return cleaning;
}

async function confirmTrial(projectDir: string, hoboHome: string, id: string) {
	if ((await trialState(projectDir, hoboHome, id)) === "ended")
		throw new LocalContainerStartError(
			"The trial has ended",
			"Use another project folder to deploy again",
		);
}

async function checkServing(check?: () => Promise<boolean>): Promise<{
	healthy: boolean;
	quarantine?: ContainerDrift | undefined;
}> {
	if (!check) return { healthy: true };
	try {
		return { healthy: await check() };
	} catch (error) {
		return {
			healthy: false,
			quarantine:
				error instanceof LocalContainerQuarantineError
					? error.drift
					: undefined,
		};
	}
}

process.on("message", (message) => {
	if (!isJsonObject(message)) return;
	if (message.type === "committed") {
		committed = true;
		if (awaitingCommit) clearTimeout(awaitingCommit);
		if (receipt && trial) {
			const { projectDir, hoboHome } = receipt;
			const { id, ends } = trial;
			cancelTrialEnd = enforceLocalTrialEnd({
				ends,
				state: () => trialState(projectDir, hoboHome, id),
				stop: () =>
					stop("expired").catch(async (error) => {
						await stopTrialContainers(projectDir, id);
						throw error;
					}),
				stopped: () => {
					control?.close();
					void cleanUpTrial().then(() => process.exit(0));
				},
			});
		} else if (receipt?.expiresAt)
			expiry = setTimeout(
				() => {
					void stop("expired").then(
						() => {
							control?.close();
							process.exit(0);
						},
						() => process.exit(1),
					);
				},
				Math.max(0, Date.parse(receipt.expiresAt) - Date.now()),
			);
		return;
	}
	if (
		message.type !== "start" ||
		!isJsonObject(message.launch) ||
		receipt ||
		closeServe
	)
		return;
	const rawLaunch = message.launch;
	void (async () => {
		if (!token) throw new Error("Local control authority is missing");
		const launch = fromJson(LocalDeploymentLaunchSchema, rawLaunch);
		if (!isLocalDeploymentFingerprint(launch.contentFingerprint))
			throw new Error("Approved local deployment snapshot is unavailable");
		const executionProjectDir = localDeploymentSnapshotDirectory(
			launch.projectDir,
			launch.contentFingerprint,
		);
		if (
			(await fingerprintLocalDeployment(
				executionProjectDir,
				launch.hoboHome,
			)) !== launch.contentFingerprint
		)
			throw new Error("Approved local deployment snapshot is unavailable");
		const localContainers = approvedLocalContainers(message, launch);
		const localContainerDigest = localContainers?.digest;
		const { localTrialId, localTrialEndsAt } = message;
		const trialId = isJsonString(localTrialId) ? localTrialId : undefined;
		if (trialId !== undefined)
			trialPlace = {
				projectDir: launch.projectDir,
				hoboHome: launch.hoboHome,
			};
		const trialEnd = isJsonNumber(localTrialEndsAt)
			? localTrialEndsAt
			: undefined;
		const endStart = async () => {
			if (trialId === undefined) return;
			const { projectDir, hoboHome } = launch;
			const state = await settledTrialState(
				() => trialState(projectDir, hoboHome, trialId),
				startup.signal,
			);
			if (state === "kept" || startup.signal.aborted) return;
			cutStartedTrial = () => stopTrialContainers(projectDir, trialId);
			startup.abort();
		};
		if (trialEnd !== undefined)
			startEnd = setTimeout(
				() => void endStart(),
				Math.max(0, trialEnd - Date.now()),
			);
		const credentials =
			localContainers && credentialProofs(token, localContainers.secrets);
		const site =
			message.staticSite === true
				? await staticSiteBindle(
						launch.projectDir,
						executionProjectDir,
						launch.hoboHome,
						launch.contentFingerprint,
					)
				: undefined;
		if (
			site &&
			(localContainers ||
				launch.componentHost !== "local" ||
				launch.bindleName !== site.definition.name)
		)
			throw new Error("Static site does not match approved local placement.");
		if (!localContainers) reportPhase("Starting");
		const serving = serveProjectOnLocalYard({
			...(site && { definition: site.definition }),
			projectDir: executionProjectDir,
			...(localContainers && {
				localContainers: {
					...localContainers,
					...(trialId !== undefined && {
						trialId,
						confirmStart: () =>
							confirmTrial(launch.projectDir, launch.hoboHome, trialId),
					}),
				},
			}),
			hoboHome: launch.hoboHome,
			componentHost: normalizeComponentHostKind(launch.componentHost),
			port: launch.port,
			onPhase: reportPhase,
			signal: startup.signal,
		});
		if (localContainers) containerStart = serving;
		const served = await serving;
		closeServe = served.close;
		startup.signal.throwIfAborted();
		reportPhase("Checking");
		const check = site ? () => site.check(served.primaryUrl) : served.check;
		if (
			site &&
			(served.probe.status !== 200 || !(await checkServing(check)).healthy)
		)
			throw new Error("Static site did not serve the approved index.html.");
		if (localContainers && !served.check)
			throw new Error("Local container readiness check is missing");
		if (served.probe.status < 100 || served.probe.status >= 500)
			throw new Error(
				`Local HTTP server failed its readiness probe (HTTP ${served.probe.status})`,
			);
		control = createServer(
			guardLoopbackRequests((request, response) => {
				if (!authorize(request.headers.authorization)) {
					response.writeHead(401).end();
					return;
				}
				if (!receipt) {
					response.writeHead(404).end();
					return;
				}
				const path = `/lease/${launch.leaseId}`;
				const identity = {
					leaseId: receipt.leaseId,
					pid: receipt.pid,
					primaryUrl: receipt.primaryUrl,
					projectDir: receipt.projectDir,
				};
				if (
					request.method === "GET" &&
					request.url === path &&
					hosting &&
					!closing
				) {
					const expected = request.headers["x-hobo-local-container-digest"];
					if (expected !== undefined && expected !== localContainerDigest) {
						response.writeHead(409).end();
						return;
					}
					void checkServing(check).then(({ healthy, quarantine }) => {
						if (!healthy || closing) {
							response
								.writeHead(503, { "content-type": "application/json" })
								.end(JSON.stringify({ quarantine }));
							return;
						}
						response.writeHead(200, { "content-type": "application/json" }).end(
							JSON.stringify({
								...identity,
								localContainerDigest,
								credentials,
							}),
						);
					});
					return;
				}
				if (request.method !== "POST" || request.url !== `${path}/shutdown`) {
					response.writeHead(404).end();
					return;
				}
				void stop("down").then(
					() => {
						response
							.writeHead(200, { "content-type": "application/json" })
							.end(JSON.stringify(identity));
						control?.close(() => process.exit(0));
					},
					(error) => {
						const quarantine =
							error instanceof LocalContainerQuarantineError
								? error.drift
								: undefined;
						response
							.writeHead(500, { "content-type": "application/json" })
							.end(JSON.stringify({ quarantine }));
					},
				);
			}),
		);
		await new Promise<void>((resolve, reject) => {
			control?.once("error", reject);
			control?.listen(0, "127.0.0.1", resolve);
		});
		const address = control.address();
		if (!address || isJsonString(address))
			throw new Error("Local control server did not bind");
		const now = new Date();
		const ends: LocalTrialEnds = {
			trial: trialEnd,
			ttl: isJsonString(message.expiresAt)
				? Date.parse(message.expiresAt)
				: launch.ttlSeconds > 0
					? now.getTime() + launch.ttlSeconds * 1000
					: undefined,
		};
		if (trialId !== undefined) trial = { id: trialId, ends };
		clearTimeout(startEnd);
		if (trialEnd !== undefined && now.getTime() >= trialEnd) await endStart();
		startup.signal.throwIfAborted();
		receipt = create(LocalDeploymentReceiptSchema, {
			schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
			projectDir: launch.projectDir,
			hoboHome: launch.hoboHome,
			pid: process.pid,
			primaryUrl: served.primaryUrl,
			controlUrl: `http://127.0.0.1:${address.port}/lease/${launch.leaseId}`,
			leaseId: launch.leaseId,
			contentFingerprint: launch.contentFingerprint,
			startedAt: now.toISOString(),
			bindleName: launch.bindleName,
			componentHost: launch.componentHost,
			brokerId: launch.brokerId,
			campId: launch.campId,
			providerId: launch.providerId,
			port: Number(new URL(served.primaryUrl).port),
			probeStatus: served.probe.status,
			resources: [...(served.resources ?? [])],
			expiresAt: ends.ttl === undefined ? "" : new Date(ends.ttl).toISOString(),
		});
		awaitingCommit = setTimeout(() => {
			if (!committed)
				void stop("startup-abandoned")
					.catch(() => undefined)
					.then(cleanUpTrial)
					.finally(() => process.exit(1));
		}, 30_000);
		tell({
			type: "ready",
			receipt: toJson(LocalDeploymentReceiptSchema, receipt),
		});
	})().catch(async (error) => {
		if (trialPlace) {
			await stop("startup-failed").catch(() => undefined);
			await cleanUpTrial();
		}
		tell({
			type: "error",
			...(error instanceof LocalContainerQuarantineError && {
				quarantine: {
					reason: error.drift.reason,
					commands: [...error.drift.commands],
				},
			}),
			message: cutStartedTrial
				? "The trial ended before the deployment was ready. Use another project folder to deploy again."
				: message.localContainerSecrets !== undefined &&
						!(error instanceof LocalContainerStartError)
					? "Local container deployment failed. Run hobo doctor to check local hosting."
					: error instanceof Error
						? error.message
						: String(error),
		});
		clearTimeout(startEnd);
		await stop("startup-failed").catch(() => undefined);
		await cutStartedTrial?.().catch(() => undefined);
		process.exit(1);
	});
});
process.on("disconnect", () => {
	if (!committed)
		void stop("startup-abandoned")
			.catch(() => undefined)
			.then(cleanUpTrial)
			.finally(() => process.exit(1));
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.once(signal, () => {
		void stop("signal").then(
			() => {
				control?.close();
				void cleanUpTrial().then(() => process.exit(0));
			},
			() => void cleanUpTrial().then(() => process.exit(1)),
		);
	});
