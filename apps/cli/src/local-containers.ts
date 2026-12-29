import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	HOBO_SIGN_IN,
	machineRunner,
	type OwnerStoreDeps,
	openInBrowser,
	ownerLocator,
	ownerStore,
	signInOwnerStore,
	storeIdOf,
	whichOnPath,
} from "@hobo/ci-cli";
import { loadBindleDefinition } from "@hobo/commands";
import { constantTimeEqual } from "@hobo/core/constant-time";
import type { BindleDefinition } from "@hobo-labs/sdk";
import {
	type BareMetalServeResult,
	serviceDiscoveryKey,
} from "./bare-metal-host.js";
import {
	composeBareMetalTopology,
	loadBareMetalYardConfig,
} from "./bare-metal-yard.js";
import { hoboSession, hoboSessionSource } from "./browserless-sign-in.js";
import { LocalCredentialRefusal } from "./local-container-credentials.js";
import {
	type DeployedResource,
	type DestinationHost,
	deployedResources,
	inspectDestination,
} from "./local-container-destination.js";
import {
	hasLocalInstallation,
	hasProjectContainers,
	type LocalContainerHost,
	LocalContainerQuarantineError,
	LocalContainerStartError,
	localContainerEngine,
	removeLocalContainers,
	runsProjectContainers,
	verifyLocalImages,
} from "./local-container-engine.js";
import {
	containerProjectIdentity,
	loadContainerPlan,
	readApprovedCompose,
	readContainerApproval,
} from "./local-container-plan.js";
import {
	isLocalCredential,
	ownerEntryPrefix,
	refuseInactiveCopy,
	refuseIncompleteData,
} from "./local-container-restore.js";
import { trackFirstSetup } from "./local-container-setup.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	localDeploymentSnapshotDirectory,
} from "./local-deployment-fingerprint.js";
import type { LocalWorkerPhase } from "./local-start-phase.js";
import {
	acquireLocalStateLock,
	LocalStateLockBusyError,
	withLocalStateLockQueued,
} from "./local-state-lock.js";
import { ownerStoreEnvironment } from "./owner-store-env.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";
import {
	createOwnerStoreSessions,
	OwnerCredentialUnavailable,
	type OwnerSignIn,
	type OwnerStoreSessions,
} from "./owner-store-session.js";

export async function approvedLocalContainers(options: {
	readonly projectDir?: string;
	readonly hoboHome: string;
	readonly definition: BindleDefinition;
	readonly workloadDigest?: `sha256:${string}`;
	readonly host?: LocalContainerHost | undefined;
	readonly preview?: boolean;
}): Promise<{ digest: `sha256:${string}` } | undefined> {
	const { projectDir, hoboHome, definition, workloadDigest } = options;
	const verifyImages = options.host?.verifyImages ?? verifyLocalImages;
	if (!projectDir || !workloadDigest || process.platform !== "linux")
		return undefined;
	try {
		const snapshot = options.preview
			? projectDir
			: localDeploymentSnapshotDirectory(projectDir, workloadDigest);
		const plan = await loadContainerPlan(
			projectDir,
			hoboHome,
			snapshot,
			definition,
		);
		await verifyImages(plan);
		return { digest: plan.digest };
	} catch {
		return undefined;
	}
}

export async function inspectLocalDestination(
	projectDir: string,
	hoboHome: string,
	host: Partial<DestinationHost>,
) {
	const project = await readContainerApproval(projectDir, hoboHome);
	const plan = await readApprovedCompose(projectDir, project.approval);
	return inspectDestination({ ...project, plan }, host);
}

export const terminalSignInFrom =
	(home?: string): OwnerSignIn =>
	async ({ cwd, vault }) => {
		const plainEnv = ownerStoreEnvironment(process.env);
		const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
		const deps: OwnerStoreDeps = {
			cwd,
			env: plainEnv,
			noBrowser: !interactive,
			hoboSession: hoboSessionSource(process.env, {
				...(home !== undefined && { home }),
			}),
			...(interactive
				? {
						runCommand: machineRunner(),
						which: (bin: string) => whichOnPath(bin),
						oauthBrowser: { open: openInBrowser, emit: () => undefined },
					}
				: undefined),
		};
		const open = (resolved = {}) =>
			ownerStore("cd", vault, { ...deps, env: { ...plainEnv, ...resolved } });
		const saved = await ownerLocator(deps).read();
		if (
			(plainEnv.INFISICAL_SIGN_IN || saved.INFISICAL_SIGN_IN) ===
				HOBO_SIGN_IN &&
			storeIdOf(plainEnv.HOBO_SECRET_STORE || saved.HOBO_SECRET_STORE) ===
				"infisical"
		) {
			const refused = (message: string, remediation: readonly string[]) => ({
				kind: "refused" as const,
				code: "HOBO_OWNER_SIGN_IN",
				message: [message, ...remediation].join(" "),
				remediation,
			});
			const session = await hoboSession(process.env, {
				...(home !== undefined && { home }),
			});
			if (!session.ok) return refused(session.message, [session.remediation]);
			const owner = await open();
			return owner.unopened
				? refused(owner.unopened.message, owner.unopened.remediation)
				: { kind: "owner", owner };
		}
		if (!interactive) return { kind: "owner", owner: await open() };
		return signInOwnerStore({
			family: "cd",
			vault,
			open,
			deps,
			plainEnv,
			workloadOidc: undefined,
			whatIf: false,
			handOff: false,
			silent: true,
			emit: () => undefined,
		});
	};

export const terminalSignIn = terminalSignInFrom();

export type OpenOwnerSession = () => Pick<
	OwnerStoreSessions,
	"establish" | "entries" | "close"
>;

export async function localAccessCredential(
	projectDir: string,
	hoboHome: string,
): Promise<string | undefined> {
	try {
		return (await readContainerApproval(projectDir, hoboHome)).approval
			.accessSecret;
	} catch {
		return undefined;
	}
}

export async function readLocalAccess(
	projectDir: string,
	hoboHome: string,
	entries: OwnerStoreEntries,
	unapplied: (secrets: Record<string, string>) => Promise<string[]>,
): Promise<string> {
	const { approval, id } = await readContainerApproval(projectDir, hoboHome);
	const { accessSecret: name, secrets } = approval;
	const encoding = name && secrets[name];
	if (!encoding) throw new Error("The approval names no access credential");
	refuseIncompleteData(hoboHome, id);
	await refuseInactiveCopy(hoboHome, id, entries);
	const entry = `${ownerEntryPrefix(id)}${name}`;
	const value = await (entries.lookup?.(entry) ?? entries.read(entry));
	if (!isLocalCredential(value, encoding))
		throw new LocalCredentialRefusal("access_missing", [entry]);
	if ((await unapplied({ [name]: value })).length > 0)
		throw new LocalCredentialRefusal("access_unapplied", [entry]);
	return value;
}

export interface LocalAccessRotation {
	readonly entry: string;
	readonly save: () => Promise<Record<string, string>>;
}

export async function resolveLocalContainerSecrets(
	input: {
		readonly projectDir: string;
		readonly hoboHome: string;
		readonly digest: string;
		readonly rotateAccess?: boolean | undefined;
		readonly ownerEntries?: OwnerStoreEntries | undefined;
		readonly openSession?: OpenOwnerSession | undefined;
		readonly onSignOutFailure?: ((message: string) => void) | undefined;
	},
	installed = hasLocalInstallation,
): Promise<{
	secrets: Record<string, string>;
	accessSecret?: string | undefined;
	rotation?: LocalAccessRotation | undefined;
	resumedSetup: boolean;
	current: () => Promise<boolean>;
	[Symbol.asyncDispose]: () => Promise<void>;
}> {
	const { approval, id, digest, projectName } = await readContainerApproval(
		input.projectDir,
		input.hoboHome,
	);
	if (digest !== input.digest) throw new Error("Local approval changed");
	const { accessSecret: accessName } = approval;
	const rotating = input.rotateAccess ? accessName : undefined;
	if (input.rotateAccess && !rotating)
		throw new Error("The approval names no access credential");
	const lock = () =>
		acquireLocalStateLock(
			join(input.hoboHome, "local-containers", `${id}.sqlite`),
		);
	const marker = join(input.hoboHome, "local-containers", `${id}.rotation`);
	const lastRotation = async () =>
		existsSync(marker) ? await readFile(marker, "utf8") : "";
	const unlock = lock();
	let rotation: LocalAccessRotation | undefined;
	const session = input.ownerEntries
		? undefined
		: (input.openSession?.() ??
			createOwnerStoreSessions({
				signIn: terminalSignInFrom(input.hoboHome),
			}));
	const closeSession = async () => {
		try {
			await session?.close();
		} catch (error) {
			input.onSignOutFailure?.(
				error instanceof Error ? error.message : String(error),
			);
		}
	};
	let signedOut: Promise<void> | undefined;
	const signOut = () => {
		signedOut ??= closeSession();
		return signedOut;
	};
	try {
		refuseIncompleteData(input.hoboHome, id);
		const declared = Object.entries(approval.secrets).flatMap(
			([key, encoding]) => (encoding ? [{ key, encoding }] : []),
		);
		if (!declared.length)
			return {
				secrets: {},
				accessSecret: accessName,
				resumedSetup: false,
				current: async () => true,
				[Symbol.asyncDispose]: async () => undefined,
			};
		const state = await session?.establish(input.projectDir, "cd");
		if (state && state.status !== "established")
			throw new LocalCredentialRefusal(
				"store_unavailable",
				[],
				state.status === "unchosen"
					? "No store is chosen for this project"
					: `Sign-in did not complete (${state.code})${state.reason ? `: ${state.reason}` : ""}`,
			);
		const entries =
			input.ownerEntries ?? session?.entries(input.projectDir, "cd");
		if (!entries)
			throw new Error(
				"Local containers require an established CD owner session",
			);
		const existing = await installed(projectName);
		await refuseInactiveCopy(input.hoboHome, id, entries).catch((error) => {
			if (
				error instanceof OwnerCredentialUnavailable &&
				error.reason === "no-session"
			)
				throw new LocalCredentialRefusal(
					"store_unavailable",
					[],
					"This session is not signed in to a store",
				);
			throw error;
		});
		const rotationRead = await lastRotation();
		const credentials = [];
		for (const { key, encoding } of declared) {
			const name = `${ownerEntryPrefix(id)}${key}`;
			const stored = await entries.read(name).catch((error) => {
				if (
					error instanceof OwnerCredentialUnavailable &&
					error.reason === "no-session"
				)
					throw new LocalCredentialRefusal(
						"store_unavailable",
						[],
						"This session is not signed in to a store",
					);
				throw error;
			});
			credentials.push({ key, encoding, name, stored });
		}
		const unusable = credentials.filter(
			({ key, encoding, stored }) =>
				key !== rotating &&
				(existing || stored !== undefined) &&
				!isLocalCredential(stored, encoding),
		);
		if (unusable.length)
			throw new LocalCredentialRefusal(
				!existing
					? "setup_unfinished"
					: unusable.every(({ key }) => key === accessName)
						? "access_missing"
						: "restore_required",
				unusable.map(({ name }) => name),
			);
		const secrets: Record<string, string> = {};
		let replacement: LocalAccessRotation | undefined;
		for (const { key, encoding, name, stored } of credentials) {
			if (key === rotating) {
				if (isLocalCredential(stored, encoding)) secrets[key] = stored;
				replacement = {
					entry: name,
					save: async () => {
						const release = lock();
						try {
							const created = randomBytes(32).toString(encoding);
							await writeFile(marker, randomUUID(), { mode: 0o600 });
							await entries.write(name, created);
							const saved = await entries.read(name);
							if (saved !== undefined && constantTimeEqual(saved, created))
								return { [key]: created };
						} catch {
						} finally {
							release();
							await signOut();
						}
						throw new LocalCredentialRefusal("access_unconfirmed", [name]);
					},
				};
				continue;
			}
			if (stored !== undefined) {
				secrets[key] = stored;
				continue;
			}
			let saved: string | undefined;
			try {
				await entries.write(name, randomBytes(32).toString(encoding));
				saved = await entries.read(name);
			} catch {}
			if (!isLocalCredential(saved, encoding))
				throw new LocalCredentialRefusal("setup_unfinished", [name]);
			secrets[key] = saved;
		}
		rotation = replacement;
		return {
			secrets,
			accessSecret: accessName,
			rotation,
			resumedSetup:
				!existing && credentials.some(({ stored }) => stored !== undefined),
			current: async () => (await lastRotation()) === rotationRead,
			[Symbol.asyncDispose]: async () => {
				if (rotation) await signOut();
			},
		};
	} finally {
		unlock();
		if (!rotation) await signOut();
	}
}

export async function withContainerLifecycle<T>(
	hoboHome: string,
	id: string,
	operation: () => Promise<T>,
) {
	try {
		return await withLocalStateLockQueued(
			join(hoboHome, "local-containers", `${id}.lifecycle.sqlite`),
			operation,
			{ timeoutMs: 45_000 },
		);
	} catch (error) {
		if (error instanceof LocalStateLockBusyError)
			throw new LocalContainerStartError(
				"An earlier start or stop of this Bindle is still finishing",
			);
		throw error;
	}
}

export function hasContainerApproval(hoboHome: string, id: string) {
	return (
		process.platform === "linux" &&
		existsSync(join(hoboHome, "local-containers", `${id}.json`))
	);
}

export async function localContainersRemain(projectDir: string) {
	return hasProjectContainers(
		containerProjectIdentity(await realpath(projectDir)).projectName,
	);
}

export async function localContainersRun(projectDir: string) {
	return runsProjectContainers(
		containerProjectIdentity(await realpath(projectDir)).projectName,
	);
}

export async function stopAbandonedLocalContainers(
	projectDir: string,
	hoboHome: string,
	engine = { remove: removeLocalContainers, exists: hasProjectContainers },
) {
	const { id, projectName } = containerProjectIdentity(
		await realpath(projectDir),
	);
	if (!hasContainerApproval(hoboHome, id)) {
		if (process.platform === "linux" && (await engine.exists(projectName)))
			throw new Error(
				"Containers from this Bindle are still running but their approval is missing. Restore the approval, then run `hobo down` again.",
			);
		return false;
	}
	const project = await readContainerApproval(projectDir, hoboHome);
	return withContainerLifecycle(hoboHome, id, () => engine.remove(project));
}

export type InterruptedStartCleanup = "none" | "removed" | "unconfirmed";

export async function stopInterruptedLocalStart(
	projectDir: string,
	hoboHome: string,
	remove = removeLocalContainers,
): Promise<InterruptedStartCleanup> {
	const { id } = containerProjectIdentity(await realpath(projectDir));
	if (!hasContainerApproval(hoboHome, id)) return "none";
	return withContainerLifecycle(hoboHome, id, async () => {
		try {
			const project = await readContainerApproval(projectDir, hoboHome);
			return (await remove(project)) ? "removed" : "none";
		} catch (error) {
			if (error instanceof LocalContainerQuarantineError) throw error;
			return "unconfirmed";
		}
	});
}

export async function serveLocalContainers(input: {
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly digest: string;
	readonly executionProjectDir: string;
	readonly workloadDigest: string;
	readonly secrets: Record<string, string>;
	readonly trialId?: string | undefined;
	readonly confirmStart?: (() => Promise<void>) | undefined;
	readonly onPhase?: ((phase: LocalWorkerPhase) => void) | undefined;
	readonly signal?: AbortSignal | undefined;
}): Promise<
	BareMetalServeResult & {
		componentHost: "oci";
		check: () => Promise<boolean>;
		resources: readonly DeployedResource[];
	}
> {
	const { projectDir, hoboHome, executionProjectDir, workloadDigest } = input;
	if (
		!isLocalDeploymentFingerprint(workloadDigest) ||
		localDeploymentSnapshotDirectory(projectDir, workloadDigest) !==
			executionProjectDir
	)
		throw new Error("Local container execution requires the approved snapshot");
	const config = loadBareMetalYardConfig(hoboHome);
	const definition = await loadBindleDefinition(executionProjectDir);
	if (!config || !definition)
		throw new Error("No local hosting configuration or Bindle");
	const plan = await loadContainerPlan(
		projectDir,
		hoboHome,
		executionProjectDir,
		definition,
	);
	if (
		plan.digest !== input.digest ||
		(await fingerprintLocalDeployment(executionProjectDir, hoboHome)) !==
			workloadDigest
	)
		throw new Error("Local container authority changed after admission");
	const yard = composeBareMetalTopology(definition, {
		yardName: config.name,
		campEnv: "dev",
		dataDir: config.dataDir,
	});
	const camp = yard.camps[0];
	if (!camp) throw new Error("Missing local Camp");
	const engine = localContainerEngine(
		plan,
		executionProjectDir,
		input.secrets,
		undefined,
		input.trialId,
	);
	const { name, port } = plan.endpoint;
	const endpoint = {
		resourceName: name,
		kind: "container",
		url: engine.primaryUrl,
		port,
		external: true,
		serviceDiscoveryKey: serviceDiscoveryKey(name),
	};
	let complete: () => void = () => undefined;
	const stopped = new Promise<void>((done) => {
		complete = done;
	});
	const probe = await withContainerLifecycle(hoboHome, plan.id, async () => {
		await input.confirmStart?.();
		return trackFirstSetup(hoboHome, plan, () =>
			engine.start(input.onPhase, input.signal),
		);
	});
	return {
		projectDir,
		bindleName: definition.name,
		yard,
		campId: camp.id,
		endpoints: [endpoint],
		exposedEndpoints: [endpoint],
		serviceDiscovery: { [endpoint.serviceDiscoveryKey]: endpoint.url },
		bindleEnv: {},
		primaryUrl: engine.primaryUrl,
		probe,
		componentHost: "oci",
		check: engine.check,
		resources: deployedResources(plan),
		close: async () => {
			await withContainerLifecycle(hoboHome, plan.id, engine.close);
			complete();
		},
		waitUntilStopped: () => stopped,
	};
}
