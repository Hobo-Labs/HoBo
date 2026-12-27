import { type ChildProcess, fork } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	accessSync,
	constants,
	existsSync,
	lstatSync,
	readFileSync,
} from "node:fs";
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import {
	type CommandModule,
	type CommandResult,
	componentHostExecution,
	deploymentIdFor,
	folderNamedRefusal,
	hasHostingCustody,
	loadProjectManifest,
	withExecution,
	type YardRuntime,
} from "@hobo/commands";
import {
	collectStream,
	deploymentViewProjection,
	manifestHostingPolicy,
} from "@hobo/control-plane";
import { UNKNOWN_EXECUTION } from "@hobo/core/execution-evidence-schemas";
import { HoboHomeUnavailable } from "@hobo/core/hobo-home";
import { z } from "zod";
import {
	type LocalDeploymentLaunch,
	LocalDeploymentLaunchSchema,
	LocalDeploymentLifecycleEventSchema,
	type LocalDeploymentReceipt,
	LocalDeploymentReceiptSchema,
} from "./_generated/composition_pb.js";
import type { LocalDeploymentCondition } from "./deployment-records.js";
import { defaultHoboHome } from "./hobo-home.js";
import { isJsonObject, isJsonString } from "./json.js";
import {
	changedCredentials,
	credentialProofs,
} from "./local-container-credentials.js";
import {
	type dockerCommand,
	interruptedByDrift,
	LocalContainerQuarantineError,
	mountedVolumes,
} from "./local-container-engine.js";
import { recoverySteps } from "./local-container-isolation.js";
import { containerProjectIdentity } from "./local-container-plan.js";
import {
	hasContainerApproval,
	type InterruptedStartCleanup,
	localContainersRemain,
	localContainersRun,
	stopAbandonedLocalContainers,
	stopInterruptedLocalStart,
} from "./local-containers.js";
import {
	handLocalControlToken,
	LOCAL_DEPLOYMENT_WORKER_STDIO,
} from "./local-control-token.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	materializeLocalDeploymentSnapshot,
} from "./local-deployment-fingerprint.js";
import {
	acquireLocalDeploymentLock,
	LOCK_FILE,
} from "./local-deployment-lock.js";
import {
	type DeletionTerminal,
	deleteLocalInstallation,
	localRemoval,
	ownerTerminal,
} from "./local-removal.js";
import {
	advancingPhases,
	isLocalWorkerPhase,
	type LocalStartPhase,
} from "./local-start-phase.js";
import type { LocalTrial } from "./local-trial.js";
import {
	asDeployingAccount,
	claimStartedHereRemediation,
	holdLocalDeployment,
	LocalDeploymentAccessDenied,
	LocalDeploymentOwnerError,
	localDeploymentHidden,
	localStarter,
	openLocalDeploymentEvents,
	projectScope,
	projectStateDirectory,
	secureProjectState,
	visibleDeployment,
} from "./project-ownership.js";
import { outputSelectionRefusal } from "./static-site.js";
import { typescriptLoaderFile } from "./typescript-loader-file.js";

const RECEIPT_FILE = "local-deployment.json";
const TOKEN_FILE = "local-deployment.token";
const CONTAINER_HOME_FILE = "local-container-home.json";
export const LOCAL_DEPLOYMENT_SCHEMA = "hobo.local-deployment/v1";

class LocalControlFailure extends Error {
	constructor(readonly status: number) {
		super(`Local deployment control failed (HTTP ${status})`);
	}
}

export class LocalDeploymentUnhealthy extends Error {
	readonly remediation = [
		"Run `hobo down`, then `hobo up`. Stored data is kept.",
	];
	constructor() {
		super(
			"The deployment is recorded as running but its services are not healthy. Docker may have restarted.",
		);
	}
}

function present(path: string) {
	return asDeployingAccount(
		() => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
	);
}

function requireWritable(paths: readonly string[]) {
	for (const path of paths)
		if (present(path))
			asDeployingAccount(() => accessSync(path, constants.W_OK));
}

async function atomicPrivateFile(path: string, value: string) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

export async function readLocalDeployment(
	projectDir: string,
): Promise<LocalDeploymentReceipt | undefined> {
	const path = join(projectStateDirectory(projectDir), RECEIPT_FILE);
	if (!present(path)) return undefined;
	const receipt = fromJson(
		LocalDeploymentReceiptSchema,
		JSON.parse(asDeployingAccount(() => readFileSync(path, "utf8"))),
	);
	const control = new URL(receipt.controlUrl);
	if (
		receipt.schemaVersion !== LOCAL_DEPLOYMENT_SCHEMA ||
		receipt.projectDir !== resolve(projectDir) ||
		!receipt.leaseId ||
		receipt.pid <= 0 ||
		control.protocol !== "http:" ||
		control.hostname !== "127.0.0.1" ||
		control.pathname !== `/lease/${receipt.leaseId}` ||
		control.username ||
		control.password ||
		control.search ||
		control.hash
	)
		throw new Error("Invalid local deployment receipt");
	return receipt;
}

const quarantineRefusal = z.object({
	quarantine: z.object({ reason: z.string(), commands: z.array(z.string()) }),
});

async function controlRequest(
	receipt: LocalDeploymentReceipt,
	options: {
		readonly shutdown?: boolean;
		readonly replacing?: boolean;
		readonly proven?: boolean;
		readonly localContainerDigest?: string;
		readonly localContainerSecrets?: Record<string, string>;
	} = {},
): Promise<string[]> {
	const { shutdown, localContainerDigest } = options;
	const token = await readFile(
		join(projectStateDirectory(receipt.projectDir), TOKEN_FILE),
		"utf8",
	);
	const response = await fetch(
		`${receipt.controlUrl}${shutdown ? "/shutdown" : ""}`,
		{
			method: shutdown ? "POST" : "GET",
			headers: {
				authorization: `Bearer ${token}`,
				...(localContainerDigest && {
					"x-hobo-local-container-digest": localContainerDigest,
				}),
			},
			redirect: "error",
			signal: AbortSignal.timeout(
				shutdown && receipt.componentHost === "oci" ? 90_000 : 15_000,
			),
		},
	);
	if (!response.ok) {
		const refusal = quarantineRefusal.safeParse(
			await response.json().catch(() => undefined),
		);
		if (refusal.success)
			throw new LocalContainerQuarantineError(refusal.data.quarantine);
		throw new LocalControlFailure(response.status);
	}
	const body: unknown = await response.json();
	if (
		!isJsonObject(body) ||
		body.leaseId !== receipt.leaseId ||
		body.pid !== receipt.pid ||
		body.primaryUrl !== receipt.primaryUrl ||
		body.projectDir !== receipt.projectDir
	)
		throw new Error(
			"Local deployment control identity did not match its receipt",
		);
	if (
		!shutdown &&
		!options.replacing &&
		body.localContainerDigest !== localContainerDigest
	)
		throw new Error(
			"Local container deployment changed. Run hobo down before changing targets.",
		);
	const { credentials } = body;
	if (!isJsonObject(credentials)) {
		if (options.proven)
			throw new Error(
				"The running services were started by an earlier HoBo version that cannot confirm their credentials. They were left running and no entry was changed. Run hobo down, then repeat this command.",
			);
		return [];
	}
	const changed = changedCredentials(
		credentialProofs(token, options.localContainerSecrets ?? {}),
		credentials,
	);
	return options.replacing
		? changed.filter((key) => credentials[key] !== undefined)
		: changed;
}

export async function unappliedSecrets(
	projectDir: string,
	localContainerSecrets: Record<string, string>,
): Promise<string[]> {
	const receipt = await readLocalDeployment(projectDir);
	return receipt
		? controlRequest(receipt, { replacing: true, localContainerSecrets })
		: [];
}

export async function recordLocalDeployment(
	receipt: LocalDeploymentReceipt,
	event: "deployment.LocalStarted" | "deployment.LocalStopped",
	reason: string,
) {
	const store = openLocalDeploymentEvents(receipt.projectDir);
	try {
		const stream = `local:${createHash("sha256").update(receipt.projectDir).digest("hex")}`;
		const history = await collectStream(store, stream);
		const value = toJson(
			LocalDeploymentLifecycleEventSchema,
			create(LocalDeploymentLifecycleEventSchema, { receipt, reason }),
		);
		if (!isJsonObject(value))
			throw new Error("Local deployment receipt serialization failed");
		const latest = history.at(-1);
		if (
			latest?.type === event &&
			isJsonObject(latest.data) &&
			isJsonObject(latest.data.receipt) &&
			latest.data.receipt.leaseId === receipt.leaseId
		)
			return;
		await store.append(stream, [{ type: event, data: value }], {
			expectedSeq: latest?.seq ?? 0,
			actor: { kind: "service", id: "hobo.local-deployment" },
			tenant: "local",
		});
	} finally {
		store.close();
	}
}

export async function clearLocalDeployment(
	receipt: LocalDeploymentReceipt,
	reason: string,
) {
	const current = await readLocalDeployment(receipt.projectDir);
	if (current?.leaseId !== receipt.leaseId) return;
	await recordLocalDeployment(receipt, "deployment.LocalStopped", reason);
	await rm(join(projectStateDirectory(receipt.projectDir), RECEIPT_FILE), {
		force: true,
	});
	await rm(join(projectStateDirectory(receipt.projectDir), TOKEN_FILE), {
		force: true,
	});
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH")
			return false;
		throw error;
	}
}

function connectionRefused(error: Error) {
	return (
		error.cause instanceof Error &&
		"code" in error.cause &&
		error.cause.code === "ECONNREFUSED"
	);
}

export async function localDeploymentCondition(
	receipt: LocalDeploymentReceipt,
	containersRun = localContainersRun,
): Promise<LocalDeploymentCondition> {
	try {
		if (processAlive(receipt.pid)) {
			const failure = await controlRequest(receipt, { replacing: true }).then(
				() => undefined,
				(error: Error) => error,
			);
			if (!failure) return { state: "running" };
			if (failure instanceof LocalContainerQuarantineError)
				return { state: "quarantined", ...failure.drift };
			if (failure instanceof LocalControlFailure && failure.status === 503)
				return { state: "unhealthy" };
			if (!connectionRefused(failure)) return { state: "unknown" };
		}
		const left =
			receipt.componentHost === "oci" &&
			(await containersRun(receipt.projectDir));
		return { state: left ? "unsupervised" : "stopped" };
	} catch {
		return { state: "unknown" };
	}
}

async function stopContainerWorker(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null || !child.pid)
		return;
	const exited = once(child, "exit");
	child.kill("SIGTERM");
	const overdue = setTimeout(() => child.kill("SIGKILL"), 240_000);
	await exited;
	clearTimeout(overdue);
}

export async function readContainerHome(projectDir: string) {
	const path = join(projectStateDirectory(projectDir), CONTAINER_HOME_FILE);
	if (!present(path)) return undefined;
	const home: unknown = JSON.parse(
		asDeployingAccount(() => readFileSync(path, "utf8")),
	);
	if (!isJsonString(home) || !isAbsolute(home))
		throw new Error("Invalid local container home record");
	return home;
}

export async function deployedContainerHome(projectDir: string) {
	return (
		(await readLocalDeployment(projectDir))?.hoboHome ??
		(await readContainerHome(projectDir))
	);
}

const CONTAINER_START_DEADLINE_MS = 480_000;

export function retainedExpiry(
	input: {
		readonly previous: string | undefined;
		readonly requestedSeconds: number;
		readonly rotating: boolean;
		readonly unchanged: boolean;
	},
	now = Date.now(),
): string | undefined {
	const { previous, requestedSeconds, rotating, unchanged } = input;
	if (!previous || requestedSeconds > 0 || (!rotating && !unchanged))
		return undefined;
	if (Date.parse(previous) - now >= CONTAINER_START_DEADLINE_MS)
		return previous;
	throw new Error(
		"This temporary deployment has expired or expires too soon to restart. No credential was changed. Add --anonymous to start it for another period.",
	);
}

export async function localDeploymentLease(projectDir: string) {
	return (await readLocalDeployment(projectDir))?.leaseId ?? null;
}

export async function startLocalDeployment(
	input: Omit<
		LocalDeploymentLaunch,
		"$typeName" | "$unknown" | "leaseId" | "contentFingerprint"
	> & {
		readonly expectedContentFingerprint?: string;
		readonly staticSite?: boolean;
		readonly expectedLeaseId?: string | null;
		readonly localContainerDigest?: string;
		readonly localContainerSecrets?: Record<string, string>;
		readonly localTrial?: LocalTrial | undefined;
		readonly localContainerAccess?: string | undefined;
		readonly credentialsCurrent?:
			| ((leaseId: string | null) => Promise<boolean>)
			| undefined;
		readonly rotateLocalContainerAccess?:
			| (() => Promise<Record<string, string>>)
			| undefined;
		readonly onPhase?: (phase: LocalStartPhase) => void;
	},
	stopContainers = stopAbandonedLocalContainers,
	containersRemain = localContainersRemain,
): Promise<{ receipt: LocalDeploymentReceipt; reused: boolean }> {
	const {
		expectedContentFingerprint,
		expectedLeaseId,
		staticSite,
		localContainerDigest,
		localContainerSecrets,
		localTrial,
		localContainerAccess,
		rotateLocalContainerAccess,
		credentialsCurrent,
		onPhase,
		...launch
	} = input;
	const reportPhase = advancingPhases<LocalStartPhase>((phase) =>
		onPhase?.(phase),
	);
	reportPhase("Preparing");
	if (
		localContainerDigest !== undefined ||
		localContainerSecrets !== undefined
	) {
		if (
			localContainerDigest === undefined ||
			!isLocalDeploymentFingerprint(localContainerDigest) ||
			launch.componentHost !== "oci" ||
			!expectedContentFingerprint ||
			!localContainerSecrets
		)
			throw new Error("Invalid local container deployment approval");
	}
	const approval =
		localContainerDigest === undefined ? {} : { localContainerDigest };
	const rotating = rotateLocalContainerAccess !== undefined;
	const credentials = {
		proven: rotating,
		...(localContainerSecrets && { localContainerSecrets }),
	};
	const projectDir = resolve(launch.projectDir);
	const hoboHome = resolve(launch.hoboHome);
	const dir = secureProjectState(projectDir);
	const releaseLock = acquireLocalDeploymentLock(dir);
	try {
		await holdLocalDeployment(
			projectDir,
			Boolean(launch.ttlSeconds),
			localContainerDigest !== undefined,
		);
		const contentFingerprint = await fingerprintLocalDeployment(
			projectDir,
			hoboHome,
		);
		if (
			expectedContentFingerprint !== undefined &&
			expectedContentFingerprint !== contentFingerprint
		)
			throw new Error("Local project inputs changed before worker startup");
		const executionProjectDir = await materializeLocalDeploymentSnapshot(
			projectDir,
			hoboHome,
			contentFingerprint,
		);
		const existing = await readLocalDeployment(projectDir);
		if (
			existing &&
			expectedLeaseId !== undefined &&
			existing.leaseId !== expectedLeaseId
		)
			throw new Error(
				"This project already has a deployment owned by a different lease",
			);
		let replacing = false;
		if (existing) {
			let healthy = false;
			let changedKeys: string[] = [];
			try {
				changedKeys = await controlRequest(
					existing,
					existing.contentFingerprint === contentFingerprint
						? { ...approval, ...credentials }
						: { replacing: true, ...credentials },
				);
				healthy = true;
			} catch (error) {
				if (processAlive(existing.pid))
					throw existing.componentHost === "oci" &&
						error instanceof LocalControlFailure &&
						error.status === 503
						? new LocalDeploymentUnhealthy()
						: error;
			}
			if (healthy) {
				const bindings = [
					"componentHost",
					"campId",
					"providerId",
					"brokerId",
					"bindleName",
				] as const;
				const changed = bindings.filter((key) => existing[key] !== launch[key]);
				if (changed.length > 0 || existing.hoboHome !== hoboHome)
					throw new Error(
						`An existing deployment uses different placement bindings (${changed.length > 0 ? changed.join(", ") : "hoboHome"}); run hobo down before changing targets`,
					);
				if (launch.ttlSeconds > 0 && !existing.expiresAt)
					throw new Error(
						"An existing permanent deployment must be stopped before requesting a temporary lease",
					);
				const replacedData = changedKeys.filter(
					(key) => key !== localContainerAccess,
				);
				if (replacedData.length > 0)
					throw new Error(
						`The running services use a different ${replacedData.join(", ")} from the one in the CD owner store. They were left running. Restore the original entry, then run hobo up again.`,
					);
				if (
					existing.contentFingerprint === contentFingerprint &&
					changedKeys.length === 0 &&
					!rotating
				) {
					if (
						expectedContentFingerprint !== undefined &&
						(await fingerprintLocalDeployment(projectDir, hoboHome)) !==
							expectedContentFingerprint
					)
						throw new Error("Local project inputs changed before worker reuse");
					reportPhase("Ready");
					return { receipt: existing, reused: true };
				}
				if (
					expectedContentFingerprint !== undefined &&
					(await fingerprintLocalDeployment(projectDir, hoboHome)) !==
						expectedContentFingerprint
				)
					throw new Error(
						"Local project inputs changed before worker replacement",
					);
				replacing = true;
			}
		}
		if (
			credentialsCurrent &&
			!(await credentialsCurrent(existing?.leaseId ?? null))
		)
			throw new Error(
				"Another hobo command changed this deployment while its credentials were being read. Run hobo up again.",
			);
		const expiresAt = retainedExpiry({
			previous: existing?.expiresAt,
			requestedSeconds: launch.ttlSeconds,
			rotating,
			unchanged:
				replacing && existing?.contentFingerprint === contentFingerprint,
		});
		if (rotating && !replacing && (await containersRemain(projectDir)))
			throw new Error(
				"Containers from this Bindle remain but the process that managed them has stopped. HoBo changed nothing. Run hobo down, then repeat hobo up --rotate-access. Add --anonymous if the deployment was temporary.",
			);
		const secrets = rotateLocalContainerAccess
			? { ...localContainerSecrets, ...(await rotateLocalContainerAccess()) }
			: localContainerSecrets;
		if (existing && replacing)
			await controlRequest(existing, { shutdown: true });
		else if (existing) {
			if (
				existing.componentHost === "oci" &&
				(!localContainerDigest || existing.hoboHome !== hoboHome)
			)
				await stopContainers(projectDir, existing.hoboHome);
			await clearLocalDeployment(existing, "process-exited");
		}
		const token = randomBytes(32).toString("base64url");
		const config = create(LocalDeploymentLaunchSchema, {
			...launch,
			...(expiresAt && {
				ttlSeconds: Math.max(
					1,
					Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000),
				),
			}),
			projectDir,
			hoboHome,
			leaseId: randomUUID(),
			contentFingerprint,
		});
		if (localContainerDigest)
			await atomicPrivateFile(
				join(dir, CONTAINER_HOME_FILE),
				JSON.stringify(hoboHome),
			);
		const js = new URL("./local-deployment-worker.js", import.meta.url);
		const worker = existsSync(fileURLToPath(js))
			? js
			: new URL("./local-deployment-worker.ts", import.meta.url);
		const child = fork(worker, [], {
			cwd: executionProjectDir,
			detached: true,
			stdio: LOCAL_DEPLOYMENT_WORKER_STDIO,
			execArgv: ["--import", typescriptLoaderFile()],
		});
		try {
			handLocalControlToken(child, token);
			const receipt = await new Promise<LocalDeploymentReceipt>(
				(resolveReady, reject) => {
					const timer = setTimeout(
						() =>
							reject(
								new Error(
									"Local deployment did not become ready before the startup deadline",
								),
							),
						localContainerDigest ? CONTAINER_START_DEADLINE_MS : 120_000,
					);
					const finish = () => clearTimeout(timer);
					child.once("error", (error) => {
						finish();
						reject(error);
					});
					child.once("exit", (code, signal) => {
						finish();
						reject(
							new Error(
								`Local deployment exited before readiness (${code ?? signal})`,
							),
						);
					});
					child.on("message", (message) => {
						if (!isJsonObject(message)) return;
						if (message.type === "phase") {
							if (isLocalWorkerPhase(message.phase)) reportPhase(message.phase);
							return;
						}
						if (message.type === "error") {
							finish();
							const refusal = quarantineRefusal.safeParse(message);
							if (refusal.success) {
								reject(
									new LocalContainerQuarantineError(refusal.data.quarantine),
								);
								return;
							}
							reject(
								new Error(
									isJsonString(message.message)
										? message.message
										: "Local deployment failed",
								),
							);
							return;
						}
						if (message.type !== "ready" || !isJsonObject(message.receipt))
							return;
						try {
							const result = fromJson(
								LocalDeploymentReceiptSchema,
								message.receipt,
							);
							if (
								result.leaseId !== config.leaseId ||
								result.pid !== child.pid ||
								result.projectDir !== projectDir ||
								result.contentFingerprint !== contentFingerprint
							)
								throw new Error("Worker readiness identity mismatch");
							finish();
							resolveReady(result);
						} catch (error) {
							finish();
							reject(error);
						}
					});
					child.send({
						type: "start",
						launch: toJson(LocalDeploymentLaunchSchema, config),
						...approval,
						staticSite,
						expiresAt,
						localContainerSecrets: secrets,
						...(localTrial && {
							localTrialId: localTrial.id,
							localTrialEndsAt: localTrial.endsAt,
						}),
					});
				},
			);
			await atomicPrivateFile(join(dir, TOKEN_FILE), token);
			await atomicPrivateFile(
				join(dir, RECEIPT_FILE),
				JSON.stringify(toJson(LocalDeploymentReceiptSchema, receipt)),
			);
			await recordLocalDeployment(receipt, "deployment.LocalStarted", "up");
			const mismatched = await controlRequest(receipt, {
				...approval,
				...(secrets && { proven: true, localContainerSecrets: secrets }),
			}).catch((error: Error) => {
				throw error instanceof LocalContainerQuarantineError
					? interruptedByDrift(error.drift)
					: error;
			});
			if (mismatched.length > 0)
				throw new Error("The worker did not start with the stored credentials");
			child.send({ type: "committed" });
			child.disconnect();
			child.unref();
			reportPhase("Ready");
			return { receipt, reused: false };
		} catch (error) {
			if (localContainerDigest) await stopContainerWorker(child);
			else child.kill("SIGTERM");
			throw error;
		}
	} finally {
		releaseLock();
	}
}

export async function stopLocalDeploymentLease(
	projectDir: string,
	leaseId: string,
	stopContainers = stopAbandonedLocalContainers,
): Promise<void> {
	const current = await readLocalDeployment(projectDir);
	if (!current || current.leaseId !== leaseId) return;
	if (await localDeploymentHidden(projectDir))
		throw new LocalDeploymentOwnerError();
	try {
		await controlRequest(current, { shutdown: true });
	} catch (error) {
		if (processAlive(current.pid)) throw error;
		const releaseLock = acquireLocalDeploymentLock(
			projectStateDirectory(projectDir),
		);
		try {
			if ((await readLocalDeployment(projectDir))?.leaseId !== leaseId) return;
			if (current.componentHost === "oci")
				await stopContainers(projectDir, current.hoboHome);
			await clearLocalDeployment(current, "process-exited");
		} finally {
			releaseLock();
		}
	}
}

const cleanupNotices = {
	none: "",
	removed:
		"Removed containers left by an interrupted start. Their volumes were kept.",
	unconfirmed:
		"Could not confirm that containers left by an interrupted start were removed. Run `hobo doctor`, then `hobo down` again.",
} satisfies Record<InterruptedStartCleanup, string>;

async function stopUnrecordedStart(
	projectDir: string,
	stopInterruptedStart: typeof stopInterruptedLocalStart,
): Promise<InterruptedStartCleanup> {
	const dir = projectStateDirectory(projectDir);
	if (!present(dir)) return "none";
	requireWritable([dir, join(dir, LOCK_FILE)]);
	const releaseLock = acquireLocalDeploymentLock(dir);
	try {
		if (await readLocalDeployment(projectDir))
			throw new Error(
				"A local deployment just started. Run `hobo down` again to stop it.",
			);
		return await stopInterruptedStart(
			projectDir,
			(await readContainerHome(projectDir)) ?? defaultHoboHome(),
		);
	} catch (error) {
		if (error instanceof HoboHomeUnavailable) return "none";
		throw error;
	} finally {
		releaseLock();
	}
}

function refuseUnsafeStop(
	run: CommandModule<"down">["run"],
): CommandModule<"down">["run"] {
	return async (input) => {
		try {
			return await run(input);
		} catch (error) {
			if (error instanceof LocalDeploymentAccessDenied)
				return {
					ok: false,
					status: "refused",
					code: "HOBO_LOCAL_DEPLOYMENT_ACCESS_DENIED",
					message:
						"hobo down: this account cannot read the deployment. HoBo changed nothing.",
					remediation: [
						"Run `hobo down` with the account that ran `hobo up` for this project.",
					],
					data: { command: "down" },
				};
			if (!(error instanceof LocalContainerQuarantineError)) throw error;
			return {
				ok: false,
				status: "needs-human",
				code: "HOBO_LOCAL_CONTAINERS_QUARANTINED",
				message: `hobo down: ${error.message}`,
				remediation: recoverySteps(error.drift.commands),
				data: { command: "down" },
			};
		}
	};
}

export async function hasRunningWorker(projectDir: string) {
	const receipt = await readLocalDeployment(projectDir);
	return receipt !== undefined && processAlive(receipt.pid);
}

async function keptVolumes(
	receipt: LocalDeploymentReceipt,
	mounted: typeof mountedVolumes,
) {
	const recorded = receipt.resources
		.filter(({ kind }) => kind === "volume")
		.map(({ name, origin }) => ({ name, origin }));
	if (receipt.componentHost !== "oci") return recorded;
	const { projectName } = containerProjectIdentity(
		await realpath(receipt.projectDir),
	);
	const anonymous = (await mounted(projectName)).filter(
		(name) => !recorded.some((volume) => volume.name === name),
	);
	return [
		...recorded,
		...anonymous.map((name) => ({ name, origin: "created" })),
	];
}

export async function whileLocalDeploymentStopped<T>(
	projectDir: string,
	then: () => Promise<T>,
): Promise<T> {
	const receipt = await readLocalDeployment(projectDir);
	if (receipt) await stopLocalDeploymentLease(projectDir, receipt.leaseId);
	const lockDirectory = projectStateDirectory(projectDir);
	if (!present(lockDirectory)) return then();
	const releaseLock = acquireLocalDeploymentLock(lockDirectory);
	try {
		if (await readLocalDeployment(projectDir))
			throw new Error("This deployment just started again");
		return await then();
	} finally {
		releaseLock();
	}
}

async function deleteLocalDeployment(
	project: string,
	selected: {
		readonly hidden: boolean;
		readonly receipt: LocalDeploymentReceipt | undefined;
		readonly recovery: boolean;
		readonly whatIf: boolean;
	},
	{
		run,
		terminal = ownerTerminal(process.env),
	}: {
		readonly run?: typeof dockerCommand;
		readonly terminal?: DeletionTerminal;
	},
): Promise<CommandResult> {
	const { hidden, receipt, recovery, whatIf } = selected;
	if (recovery)
		return {
			ok: false,
			status: "usage_error",
			code: "HOBO_USAGE",
			message:
				"hobo down: --delete does not take --recovery. Nothing was deleted and the statement was not recorded.",
			remediation: [
				"Make your own backup first, then run `hobo down --delete`.",
			],
			data: { command: "down" },
		};
	const projectDir = await realpath(project);
	const hoboHome =
		receipt?.hoboHome ??
		(await readContainerHome(projectDir)) ??
		defaultHoboHome();
	const { id } = containerProjectIdentity(projectDir);
	if (
		hidden ||
		(receipt && receipt.componentHost !== "oci") ||
		!hasContainerApproval(hoboHome, id)
	)
		return {
			ok: false,
			status: "refused",
			code: "HOBO_LOCAL_DELETE_UNAVAILABLE",
			message:
				"hobo down: --delete removes a local container deployment of the account signed in to this project, and there is none here. Nothing was deleted.",
			remediation: [
				"Run `hobo down` without --delete to stop another kind of deployment.",
			],
			data: { command: "down" },
		};
	const result = await deleteLocalInstallation({
		name: receipt?.bindleName ?? basename(projectDir),
		removal: localRemoval({ projectDir, hoboHome }, run),
		terminal,
		whatIf,
		stopped: (then) => whileLocalDeploymentStopped(projectDir, then),
	});
	return { ...result, data: { ...result.data, componentHost: "oci" } };
}

function standingResources(
	events: Awaited<ReturnType<typeof visibleDeployment>>["events"],
	deploymentId: string,
): readonly string[] {
	const view = deploymentViewProjection.get(
		deploymentViewProjection.fold(events),
		deploymentId,
	);
	return Object.entries(view?.resources ?? {})
		.filter(([, state]) => state !== "destroyed")
		.map(([name]) => name)
		.sort();
}

export function createLocalDeploymentDownCommand(
	store: YardRuntime["store"],
	yardDown?: CommandModule<"down">,
	stopInterruptedStart = stopInterruptedLocalStart,
	mounted = mountedVolumes,
	cloud?: Pick<YardRuntime, "hostingBudgetRequired">,
	deletion: {
		readonly run?: typeof dockerCommand;
		readonly terminal?: DeletionTerminal;
	} = {},
): CommandModule<"down"> {
	const command: CommandModule<"down"> = {
		implemented: true,
		run: refuseUnsafeStop(async (input) => {
			const projectDir = input.context.projectDir ?? input.context.cwd;
			const selection = outputSelectionRefusal(input.context.cwd, projectDir);
			if (selection) return selection;
			const localHidden = await localDeploymentHidden(projectDir);
			const receipt = localHidden
				? undefined
				: await readLocalDeployment(projectDir);
			const deploymentId = deploymentIdFor(projectDir);
			const scope = await projectScope(projectDir);
			const { hidden, events } = await visibleDeployment(
				store,
				projectDir,
				deploymentId,
				async () => scope,
			);
			if (
				localHidden &&
				events.length === 0 &&
				(await localStarter(projectDir)) === "this-account"
			)
				return {
					ok: false,
					status: "denied",
					code: "HOBO_DOWN_DENIED",
					message: "hobo down: this deployment was started while signed out",
					remediation: claimStartedHereRemediation,
					data: { command: "down" },
				};
			if (input.flags.delete)
				return deleteLocalDeployment(
					projectDir,
					{
						hidden: localHidden,
						receipt,
						recovery: Boolean(input.flags.recovery?.length),
						whatIf: input.flags.whatIf === true,
					},
					deletion,
				);
			const recorded = hasHostingCustody(events);
			if (recorded) {
				if (yardDown && !receipt) {
					const result = await yardDown.run(input);
					if (result.code !== "HOBO_CLI_STUB") return result;
				}
				return {
					ok: false,
					status: "needs-human",
					code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
					message: receipt
						? "The Yard has a budgeted deployment and this project also records a local process."
						: "This deployment has recorded hosting custody and requires its owning supervisor.",
					remediation: [
						"Reconnect the hosting supervisor with the original project manifest and verify the recorded resources before teardown.",
					],
					data: {
						command: "down",
						deploymentId,
						localLeaseId: receipt?.leaseId,
					},
				};
			}
			if (!receipt) {
				if (cloud && !hidden && events.length === 0) {
					const refusal = await folderNamedRefusal(
						store,
						projectDir,
						scope,
						"down",
					);
					if (refusal) return refusal;
				}
				const cleanup =
					input.flags.whatIf || localHidden
						? "none"
						: await stopUnrecordedStart(projectDir, stopInterruptedStart);
				const standing =
					hidden || yardDown ? [] : standingResources(events, deploymentId);
				const yard =
					standing.length > 0
						? {
								ok: false,
								status: "needs-human",
								code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
								message: `Cloud resources on record for this project may still be running (${standing.join(", ")}), and this session has no cloud provider to remove them with. Nothing was removed from the cloud.`,
								remediation: [
									"Run `hobo down` again with the cloud provider that deployed them set up.",
								],
								data: { command: "down", deploymentId, resources: standing },
							}
						: hidden || (cloud && events.length === 0)
							? undefined
							: await yardDown?.run(input);
				const unseen = cloud !== undefined && !yard;
				const manifest = unseen
					? await loadProjectManifest(projectDir)
					: undefined;
				if (
					unseen &&
					(cloud.hostingBudgetRequired ||
						(manifest && manifestHostingPolicy(manifest).required)) &&
					cleanup !== "unconfirmed"
				)
					return {
						ok: false,
						status: "needs-human",
						code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
						message: `${[cleanupNotices[cleanup], "No deployment is recorded here for the account signed in to this project."].filter(Boolean).join(" ")} Paid resources started elsewhere may still be running.`,
						remediation: [
							"Run `hobo down` as the owner, on the machine and with the HoBo home that deployed it.",
						],
						data: { command: "down", deploymentId },
					};
				const result =
					yard && (yard.code !== "HOBO_CLI_STUB" || cleanup !== "removed")
						? yard
						: {
								ok: true,
								status: cleanup === "removed" ? "destroyed" : "not_deployed",
								code: "HOBO_OK",
								message:
									cleanup === "none"
										? `No deployment is running for the account signed in to this project${unseen ? ". Resources deployed from another machine or HoBo home may still be running" : ""}`
										: "",
								data: {
									command: "down",
									...(input.flags.whatIf && { whatIf: true }),
								},
							};
				return {
					...result,
					...(cleanup === "unconfirmed" && {
						ok: false,
						status: "failed",
						code: "HOBO_LOCAL_CLEANUP_UNCONFIRMED",
					}),
					message: [cleanupNotices[cleanup], result.message]
						.filter(Boolean)
						.join(" "),
				};
			}
			if (input.flags.recovery?.length)
				return {
					ok: false,
					status: "usage_error",
					code: "HOBO_USAGE",
					message:
						"hobo down: a local deployment does not take --recovery. Nothing was stopped and the statement was not recorded.",
					remediation: [
						"Run `hobo down` without --recovery. It keeps the data volumes and lists them. Keep your own backups of them.",
					],
					data: { command: "down" },
				};
			const kept = await keptVolumes(receipt, mounted);
			if (input.flags.whatIf)
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: `hobo down --what-if would stop local deployment ${receipt.bindleName}`,
					data: {
						command: "down",
						whatIf: true,
						componentHost: receipt.componentHost,
						deploymentId: receipt.leaseId,
						wouldDestroy: [receipt.bindleName],
						wouldKeep: kept,
					},
				};
			await stopLocalDeploymentLease(projectDir, receipt.leaseId);
			return {
				ok: true,
				status: "destroyed",
				code: "HOBO_OK",
				message: `Stopped local deployment ${receipt.bindleName}`,
				data: {
					command: "down",
					componentHost: receipt.componentHost,
					deploymentId: receipt.leaseId,
					primaryUrl: receipt.primaryUrl,
					kept,
				},
			};
		}),
	};
	return withExecution("down", command, ({ data }) => {
		if (data?.componentHost !== undefined)
			return componentHostExecution(String(data.componentHost));
		return data?.whatIf === true ? UNKNOWN_EXECUTION : undefined;
	});
}
