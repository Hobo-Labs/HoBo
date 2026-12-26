import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import {
	type ClaimBundle,
	type ClaimCommand,
	type ClaimCoordinatorState,
	ClaimError,
	cleanupRequests,
	type GuestLease,
	leaseDeadline,
} from "@hobo/claims";
import type { CommandResult } from "@hobo/commands";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import { z } from "zod";
import type { ClaimOwnershipVerifier } from "./claim-ceremony.js";
import {
	applyClaimCommand,
	type ClaimRuntime,
	isStaleClaimWrite,
	loadClaimState,
	trialAwaitsOwner,
	trialIsClosed,
} from "./claim-plane.js";
import { defaultHoboHome, isDefaultHome } from "./hobo-home.js";
import { dockerCommand, TRIAL_LABEL } from "./local-container-engine.js";
import {
	containerProjectIdentity,
	type LocalContainerPlan,
	readContainerApproval,
} from "./local-container-plan.js";
import { withContainerLifecycle } from "./local-containers.js";
import type { LocalTrialView } from "./local-trial-end.js";
import { systemClock } from "./system-clock.js";
import { sweepOneTrial, type TrialResourceRemover } from "./trial-sweep.js";

export const LOCAL_TRIAL_PROVIDER = "docker-engine";
export const LOCAL_TRIAL_ITEM = "trial";
const STRATEGY = "bootstrap.docker-engine.owner-approval/v1";
const SUBJECT_PREFIX = "docker-engine://local/";
const BEGIN_ATTEMPTS = 5;
const REMOVE_TIMEOUT_MS = 25_000;

export type LocalTrial = {
	readonly id: string;
	readonly endsAt: number | undefined;
};

export type LocalTrialAdmission =
	| { readonly kind: "none" }
	| { readonly kind: "trial"; readonly trial: LocalTrial }
	| { readonly kind: "refused"; readonly refusal: CommandResult };

type Docker = typeof dockerCommand;

const trialRefOf = (id: string) => `local-${id}`;

export async function localTrialRef(projectDir: string): Promise<string> {
	return trialRefOf(containerProjectIdentity(await realpath(projectDir)).id);
}

export class LocalTrialCleanupError extends Error {
	constructor(
		readonly code:
			| "TRIAL_OBJECTS_REMAIN"
			| "UNLABELLED_OBJECTS"
			| "TRIAL_APPROVAL_MISSING",
	) {
		super("The trial's Docker objects could not all be removed");
	}
}

const projectNameOf = (id: string) => `hobo-${id.slice(0, 20)}`;

function subjectId(subjectRef: string): string {
	const id = subjectRef.slice(SUBJECT_PREFIX.length);
	if (!subjectRef.startsWith(SUBJECT_PREFIX) || !/^[a-f0-9]{64}$/u.test(id))
		throw new Error("The trial does not name a local Docker deployment");
	return id;
}

const KINDS = {
	container: ["ps", "--all", "--no-trunc"],
	network: ["network", "ls", "--no-trunc"],
	volume: ["volume", "ls"],
} as const;
type Kind = keyof typeof KINDS;

const listed = z.object({
	name: z.string(),
	trial: z.string(),
	id: z.string().optional(),
	project: z.string().optional(),
	approval: z.string().optional(),
});
export type DockerObject = z.infer<typeof listed> & { readonly kind: Kind };

export async function objectsOf(
	projectName: string,
	run: Docker,
): Promise<readonly DockerObject[]> {
	const found = await Promise.all(
		(Object.keys(KINDS) as Kind[]).map(async (kind) => {
			const name = kind === "container" ? "Names" : "Name";
			const list = (filter: string) =>
				run([
					...KINDS[kind],
					"--filter",
					filter,
					"--format",
					`{"name":{{json .${name}}},"id":{{json .${kind === "volume" ? "Name" : "ID"}}},"trial":{{json (.Label "${TRIAL_LABEL}")}},"project":{{json (.Label "com.docker.compose.project")}},"approval":{{json (.Label "io.hobo.approval")}}}`,
				]);
			const rows = await Promise.all([
				list(`label=com.docker.compose.project=${projectName}`),
				list(`name=${projectName}`),
			]);
			return [...new Set(rows.join("\n").split("\n").filter(Boolean))].map(
				(row) => ({ kind, ...listed.parse(JSON.parse(row)) }),
			);
		}),
	);
	return found.flat();
}

const imageVolumes = z.record(z.string(), z.object({})).nullable();

async function undeletableService(
	{ plan, approval }: LocalContainerPlan,
	run: Docker,
): Promise<string | undefined> {
	for (const [name, spec] of Object.entries(plan.services)) {
		const image = approval.images[name] ?? "";
		const declared = imageVolumes.parse(
			JSON.parse(
				await run([
					"image",
					"inspect",
					"--format",
					"{{json .Config.Volumes}}",
					image,
				]),
			),
		);
		const mounted = new Set(
			[
				...(spec.volumes ?? []).map(({ target }) => target),
				...(spec.tmpfs ?? []).map((entry) => entry.split(":")[0] ?? ""),
			].map((path) => posix.resolve("/", path)),
		);
		if (
			Object.keys(declared ?? {}).some(
				(path) => !mounted.has(posix.resolve("/", path)),
			)
		)
			return name;
	}
	return undefined;
}

function refuse(
	code: string,
	message: string,
	remediation: readonly string[],
): LocalTrialAdmission {
	return {
		kind: "refused",
		refusal: {
			ok: false,
			status: "trial_refused",
			code,
			message: `hobo up: ${message} Nothing was started.`,
			remediation: [...remediation],
			data: { command: "up" },
		},
	};
}

function trialCommands(
	deploymentRef: string,
	subjectRef: string,
	lease: GuestLease,
): readonly ClaimCommand[] {
	const deadline = leaseDeadline(lease);
	const bundle: ClaimBundle = {
		schemaVersion: "hobo.claim-bundle/v1",
		id: `${lease.id}-claim`,
		deploymentRef,
		items: [
			{
				id: LOCAL_TRIAL_ITEM,
				subjectRef,
				subjectKind: "camp",
				providerId: LOCAL_TRIAL_PROVIDER,
				claimStrategyRef: "claim.docker-engine.approval-owner/v1",
				mode: "resource-claim",
				...(deadline === undefined ? undefined : { deadline }),
				continuity: {
					endpoint: "preserved",
					data: "preserved",
					credentials: "retained",
				},
				creatorAuthorityAfterClaim: "absent",
				verificationRef: "verify.docker-engine.approval-owner/v1",
				postClaimActions: [],
				completedPostClaimActions: [],
				status: "pending",
			},
		],
		dependencyEdges: [],
		atomicity: "single-resource",
		compensation: {
			onTimeout: "destroy",
			onPartialClaim: "continue-and-repair",
		},
		status: "pending",
		...(deadline === undefined ? undefined : { earliestDeadline: deadline }),
	};
	return [
		{ kind: "ReserveGuestLease", lease },
		{
			kind: "RecordProvisionedSubject",
			subjectRef,
			subjectKind: "camp",
			providerId: LOCAL_TRIAL_PROVIDER,
			idempotencyKey: lease.id,
		},
		{ kind: "AttachClaimBundle", bundle },
	];
}

function isRecorded(state: ClaimCoordinatorState, command: ClaimCommand) {
	switch (command.kind) {
		case "ReserveGuestLease":
			return state.lease !== undefined;
		case "RecordProvisionedSubject":
			return state.provisionedSubjects.includes(command.subjectRef);
		default:
			return state.bundle !== undefined;
	}
}

type LocalTrialRequest = {
	readonly runtime: ClaimRuntime | undefined;
	readonly hoboHome: string;
	readonly plan: LocalContainerPlan;
	readonly now?: () => number;
	readonly env?: NodeJS.ProcessEnv;
	readonly run?: Docker;
	readonly recordedOnly?: boolean;
};

async function admit(
	request: LocalTrialRequest & { readonly runtime: ClaimRuntime },
): Promise<LocalTrialAdmission> {
	const { runtime, plan, now = Date.now } = request;
	const run = request.run ?? dockerCommand;
	const { trialSeconds } = plan.approval;
	const deploymentRef = trialRefOf(plan.id);
	const subjectRef = `${SUBJECT_PREFIX}${plan.id}`;
	const nowMs = now();
	let current = await loadClaimState(runtime, deploymentRef, nowMs);
	const { lease: held } = current.state;
	if (held === undefined && trialSeconds === undefined) return { kind: "none" };
	if (held === undefined && request.recordedOnly)
		return refuse(
			"HOBO_UP_TRIAL_UNAVAILABLE",
			"this command cannot tell you when a trial ends, so it does not start one.",
			["Run `hobo up` in the project folder to start the trial."],
		);
	if (!isDefaultHome(request.hoboHome, request.env ?? process.env))
		return refuse(
			"HOBO_UP_TRIAL_HOME_UNSUPPORTED",
			"a trial must use the default HoBo home, because only that home is checked for ended trials.",
			["Set HOBO_HOME to this home and omit `--home`."],
		);
	if (trialIsClosed(current.state))
		return refuse(
			"CLAIM_EXPIRED",
			"the trial in this folder has ended, and its data is deleted or due for deletion.",
			[
				"Run `hobo claim status trial` to see the cleanup.",
				"Use another project folder to deploy again.",
			],
		);
	const kept = held !== undefined && !trialAwaitsOwner(current.state);
	if (
		held !== undefined &&
		!kept &&
		held.expiresAt !== held.createdAt + (trialSeconds ?? 0) * 1000
	)
		return refuse(
			"HOBO_UP_TRIAL_CHANGED",
			`the approval no longer matches the trial that is running in this folder, which still ends at ${new Date(leaseDeadline(held) ?? nowMs).toISOString()}.`,
			[
				"Run `hobo claim finalize trial` to keep its data, then `hobo up`.",
				"Or restore the earlier `trialSeconds` in the approval.",
			],
		);
	if (held === undefined && (await objectsOf(plan.projectName, run)).length > 0)
		return refuse(
			"HOBO_UP_TRIAL_PROJECT_IN_USE",
			"this project already has containers, networks or volumes, and a trial would delete them when it ends.",
			[
				"Remove `trialSeconds` from the approval to keep running this deployment.",
				"Use another project folder for a trial.",
			],
		);
	if (!kept && (plan.approval.destination?.adoptedVolumes.length ?? 0) > 0)
		return refuse(
			"HOBO_UP_TRIAL_ADOPTED_DATA",
			"the approval adopts volumes that existed before, and a trial must never put them at risk.",
			["Remove `trialSeconds` from the approval to run this deployment."],
		);
	if (!kept && plan.approval.socketService !== undefined)
		return refuse(
			"HOBO_UP_TRIAL_DOCKER_ACCESS",
			`service ${plan.approval.socketService} can use the Docker socket, so it could create containers and data that HoBo could not find when the trial ends.`,
			["Remove `trialSeconds` from the approval to run this deployment."],
		);
	const service = kept ? undefined : await undeletableService(plan, run);
	if (service !== undefined)
		return refuse(
			"HOBO_UP_TRIAL_DATA_UNTRACKED",
			`the image of service ${service} stores data in a volume the plan does not name, so HoBo could not delete it when the trial ends.`,
			["Declare a named volume or a tmpfs for that path in the Compose file."],
		);
	const lease: GuestLease = held ?? {
		schemaVersion: "hobo.guest-lease/v1",
		id: `trial-${randomUUID()}`,
		subjectRef,
		bootstrapStrategyRef: STRATEGY,
		bootstrapClass: "local",
		createdAt: nowMs,
		expiresAt: nowMs + (trialSeconds ?? 0) * 1000,
		renewable: false,
		renewalCount: 0,
		cleanupPolicy: "delete",
		status: "active",
		fencingToken: current.state.fencingToken,
	};
	for (const command of trialCommands(deploymentRef, subjectRef, lease)) {
		if (isRecorded(current.state, command)) continue;
		const applied = await applyClaimCommand(runtime, current, command);
		current = {
			state: applied.state,
			seq: applied.seq,
			commandCount: current.commandCount + 1,
		};
	}
	return {
		kind: "trial",
		trial: {
			id: lease.id,
			endsAt: trialAwaitsOwner(current.state)
				? leaseDeadline(lease)
				: undefined,
		},
	};
}

export async function beginLocalTrial(
	request: LocalTrialRequest,
): Promise<LocalTrialAdmission> {
	const { runtime, plan } = request;
	if (runtime === undefined) {
		const dataDir = join(defaultHoboHome(request.env), "runtime");
		if (plan.approval.trialSeconds === undefined && !existsSync(dataDir))
			return { kind: "none" };
		const store = createRuntimeLocalEventStore({ dataDir, clock: systemClock });
		try {
			return await beginLocalTrial({
				...request,
				runtime: { store },
				recordedOnly: true,
			});
		} finally {
			store.close();
		}
	}
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await admit({ ...request, runtime });
		} catch (error) {
			if (attempt === BEGIN_ATTEMPTS || !isStaleClaimWrite(error)) throw error;
		}
	}
}

export type LocalTrialReader = (
	projectDir: string,
) => Promise<LocalTrialView | undefined>;

export async function readLocalTrial(
	runtime: ClaimRuntime | undefined,
	projectDir: string,
	nowMs: number,
	env?: NodeJS.ProcessEnv,
): Promise<LocalTrialView | undefined> {
	if (runtime === undefined) {
		const dataDir = join(defaultHoboHome(env), "runtime");
		if (!existsSync(dataDir)) return undefined;
		const store = createRuntimeLocalEventStore({ dataDir, clock: systemClock });
		try {
			return await readLocalTrial({ store }, projectDir, nowMs);
		} finally {
			store.close();
		}
	}
	const { state } = await loadClaimState(
		runtime,
		await localTrialRef(projectDir),
		nowMs,
	);
	const { lease } = state;
	if (lease === undefined) return undefined;
	const running = trialAwaitsOwner(state) ? "running" : "kept";
	return {
		id: lease.id,
		endsAt: leaseDeadline(lease),
		state: trialIsClosed(state) ? "ended" : running,
	};
}

export async function localTrialState(
	runtime: ClaimRuntime,
	projectDir: string,
	trialId: string,
	nowMs: number,
): Promise<LocalTrialView["state"]> {
	const trial = await readLocalTrial(runtime, projectDir, nowMs);
	return trial?.id === trialId ? trial.state : "ended";
}

export async function stopTrialContainers(
	projectDir: string,
	trialId: string,
	run: Docker = dockerCommand,
): Promise<void> {
	const { id } = containerProjectIdentity(await realpath(projectDir));
	const names = (await objectsOf(projectNameOf(id), run))
		.filter(({ kind, trial }) => kind === "container" && trial === trialId)
		.map(({ name }) => name);
	if (names.length > 0)
		await run(["rm", "--force", ...names], undefined, REMOVE_TIMEOUT_MS);
}

const adoption = z.object({
	destination: z.object({ adoptedVolumes: z.array(z.string()) }).optional(),
});

async function adoptedVolumes(hoboHome: string, id: string) {
	try {
		const raw = await readFile(
			join(hoboHome, "local-containers", `${id}.json`),
			"utf8",
		);
		const { destination } = adoption.parse(JSON.parse(raw));
		return new Set(
			destination?.adoptedVolumes.map((key) => `${projectNameOf(id)}_${key}`),
		);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			throw new LocalTrialCleanupError("TRIAL_APPROVAL_MISSING");
		throw error;
	}
}

const REMOVALS: readonly (readonly [Kind, readonly string[]])[] = [
	["container", ["rm", "--force", "--volumes"]],
	["network", ["network", "rm"]],
	["volume", ["volume", "rm"]],
];

export function localTrialRemover(deps: {
	readonly runtime: ClaimRuntime;
	readonly run?: Docker;
	readonly hoboHome?: () => string;
	readonly now?: () => number;
}): TrialResourceRemover {
	const { runtime, run = dockerCommand, now = Date.now } = deps;
	return async ({ subjectRef, leaseId }, signal) => {
		const id = subjectId(subjectRef);
		const hoboHome = (deps.hoboHome ?? defaultHoboHome)();
		const isDue = async () => {
			const { state } = await loadClaimState(runtime, trialRefOf(id), now());
			return (
				state.lease?.id === leaseId &&
				cleanupRequests(state).some(
					(request) => request.subjectRef === subjectRef,
				)
			);
		};
		const ownObjects = async () => {
			const objects = await objectsOf(projectNameOf(id), run);
			if (!objects.some(({ kind }) => kind === "volume")) return objects;
			const adopted = await adoptedVolumes(hoboHome, id);
			return objects.filter(
				({ kind, name }) => kind !== "volume" || !adopted.has(name),
			);
		};
		return withContainerLifecycle(hoboHome, id, async () => {
			let found = false;
			for (const [kind, command] of REMOVALS) {
				const objects =
					kind === "volume"
						? await ownObjects()
						: await objectsOf(projectNameOf(id), run);
				const names = objects
					.filter((object) => object.kind === kind && object.trial === leaseId)
					.map(({ name }) => name);
				if (!(await isDue())) return "claimed";
				signal.throwIfAborted();
				if (names.length === 0) continue;
				found = true;
				await run(
					[...command, ...names],
					undefined,
					REMOVE_TIMEOUT_MS,
					signal,
				).catch(() => undefined);
			}
			const left = await ownObjects();
			if (left.length > 0)
				throw new LocalTrialCleanupError(
					left.some(({ trial }) => trial === leaseId)
						? "TRIAL_OBJECTS_REMAIN"
						: "UNLABELLED_OBJECTS",
				);
			return found ? "removed" : "gone";
		});
	};
}

const composedServices = z.object({
	services: z.record(
		z.string(),
		z.object({
			volumes: z
				.array(z.object({ type: z.string(), source: z.string() }))
				.optional(),
		}),
	),
});

export function localTrialVerifier(deps: {
	readonly env: NodeJS.ProcessEnv;
	readonly runtime: ClaimRuntime;
	readonly run?: Docker;
}): ClaimOwnershipVerifier {
	const run = deps.run ?? dockerCommand;
	return async ({ item, nowMs, home, projectDir }) => {
		const refused = (reason: string) =>
			new ClaimError("CLAIM_NOT_VERIFIED", reason);
		if (deps.env.HOBO_AGENT_ID?.trim())
			throw refused(
				"an agent session cannot keep a trial; the owner of this machine must run this command",
			);
		if (projectDir === undefined)
			throw refused("run this command in the trial's project folder");
		const id = subjectId(item.subjectRef);
		const approved = await readContainerApproval(
			projectDir,
			home ?? defaultHoboHome(deps.env),
		);
		if (approved.id !== id)
			throw refused(
				"this trial belongs to a different folder with the same name; run this command there",
			);
		const { state } = await loadClaimState(deps.runtime, trialRefOf(id), nowMs);
		const compose = await readFile(join(projectDir, "local.compose.json"));
		if (
			createHash("sha256").update(compose).digest("hex") !==
			approved.approval.composeSha256
		)
			throw refused("local.compose.json no longer matches its approval");
		const { services } = composedServices.parse(
			JSON.parse(compose.toString("utf8")),
		);
		const planned = Object.values(services).flatMap(({ volumes = [] }) =>
			volumes
				.filter(({ type }) => type === "volume")
				.map(({ source }) => source),
		);
		const found = await objectsOf(approved.projectName, run);
		if (found.length === 0)
			throw refused("Docker has nothing left of this trial");
		if (found.some(({ trial }) => trial !== state.lease?.id))
			throw refused(
				"this project has Docker objects that the trial did not create",
			);
		const names = new Set(found.map(({ kind, name }) => `${kind}/${name}`));
		if (
			planned.some((key) => !names.has(`volume/${approved.projectName}_${key}`))
		)
			throw refused("some of the trial's volumes are missing");
		const evidence = createHash("sha256")
			.update(JSON.stringify([approved.digest, ...[...names].sort()]))
			.digest("hex");
		return {
			verified: true,
			onlyBeforeEnd: true,
			evidenceRef: `docker-engine://approval-owner/${evidence}`,
		};
	};
}

export const localTrialRemovers = (runtime: ClaimRuntime) => ({
	[LOCAL_TRIAL_PROVIDER]: localTrialRemover({ runtime }),
});

export async function removeEndedTrial(input: {
	readonly runtime: ClaimRuntime | undefined;
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly now?: () => number;
	readonly run?: Docker;
}): Promise<void> {
	const { runtime, projectDir, hoboHome, now = Date.now, run } = input;
	if (runtime === undefined) {
		const dataDir = join(hoboHome, "runtime");
		if (!existsSync(dataDir)) return;
		const store = createRuntimeLocalEventStore({ dataDir, clock: systemClock });
		try {
			return await removeEndedTrial({ ...input, runtime: { store } });
		} finally {
			store.close();
		}
	}
	const remover = localTrialRemover({
		runtime,
		hoboHome: () => hoboHome,
		now,
		...(run && { run }),
	});
	await sweepOneTrial(
		{
			runtime,
			now,
			removers: { [LOCAL_TRIAL_PROVIDER]: remover },
			report: () => undefined,
		},
		await localTrialRef(projectDir),
	);
}
