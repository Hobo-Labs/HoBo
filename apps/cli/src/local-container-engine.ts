import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { isJsonString } from "./json.js";
import {
	approvedImage,
	type ContainerDrift,
	containerDrift,
	containerIsolation,
	imageFormat,
	isolationFormat,
	networkFormat,
	projectNetwork,
	projectVolume,
	recreateCommands,
	runningContainer,
	runningFormat,
	unknownVolumeOwner,
	volumeFormat,
} from "./local-container-isolation.js";
import { type LocalContainerPlan, socketPath } from "./local-container-plan.js";
import type { LocalWorkerPhase } from "./local-start-phase.js";
import { loopbackStatus } from "./loopback-status.js";

export const TRIAL_LABEL = "io.hobo.trial";

export class LocalContainerStartError extends Error {
	constructor(
		readonly reason: string,
		next = "Stored data was kept. Run `hobo up` again to retry",
		options?: ErrorOptions,
	) {
		super(`${reason}. ${next}.`, options);
	}
}

export class LocalContainerUnhealthyError extends LocalContainerStartError {
	constructor(
		reason: string,
		readonly pending: ReadonlySet<string>,
		readonly failed: boolean,
	) {
		super(reason);
	}
}

function commandList(commands: readonly string[]) {
	return commands.map((command) => `\`${command}\``).join(", then ");
}

export class LocalContainerQuarantineError extends LocalContainerStartError {
	constructor(readonly drift: ContainerDrift) {
		super(
			drift.reason,
			`The deployment is quarantined and HoBo changed nothing. Stored data was kept. Run ${commandList(drift.commands)} to recreate the approved containers`,
		);
	}
}

export function interruptedByDrift({ reason, commands }: ContainerDrift) {
	return new LocalContainerStartError(
		reason,
		`HoBo stopped this start. Stored data was kept. Run ${commandList(commands)} to retry`,
	);
}

export function dockerCommand(
	args: readonly string[],
	stdin?: string,
	timeout = 10000,
	signal?: AbortSignal,
) {
	return new Promise<string>((resolve, reject) => {
		const child = execFile(
			"docker",
			["--host", `unix://${socketPath}`, ...args],
			{
				timeout,
				env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout) => {
				signal?.removeEventListener("abort", interrupt);
				if (error)
					reject(
						new Error(
							"The local Docker engine could not complete " +
								args[0] +
								". Check the local engine, approved image IDs and loopback port.",
						),
					);
				else resolve(stdout.trim());
			},
		);
		const interrupt = () => child.kill("SIGTERM");
		signal?.addEventListener("abort", interrupt, { once: true });
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(stdin);
	});
}

export async function verifyLocalImages(
	{ approval, plan }: LocalContainerPlan,
	run = dockerCommand,
) {
	const services = Object.entries(plan.services);
	const ids = services.map(([name]) => approval.images[name]);
	const lines = await run([
		"image",
		"inspect",
		"--format",
		"{{.Id}}",
		...services.map(([, spec]) => spec.image),
	]);
	if (lines !== ids.join("\n"))
		throw new Error("Local container image identity mismatch");
}

function projectFilter(projectName: string) {
	return ["--filter", `label=com.docker.compose.project=${projectName}`];
}
async function hasLocalVolumes(projectName: string) {
	return (
		(await dockerCommand([
			"volume",
			"ls",
			"--filter",
			`name=${projectName}_`,
			"--quiet",
		])) !== ""
	);
}
const label = z
	.string()
	.nullish()
	.transform((value) => value ?? "");
const container = z.strictObject({
	id: z.string().regex(/^[a-f0-9]{64}$/u),
	image: z.string(),
	name: label,
	approval: label,
	state: z.object({
		Status: z.enum([
			"created",
			"running",
			"paused",
			"restarting",
			"removing",
			"exited",
			"dead",
		]),
		Health: z
			.object({
				Status: z.enum(["", "none", "starting", "healthy", "unhealthy"]),
			})
			.nullish(),
		StartedAt: z.string().optional(),
	}),
	restarts: z.number().optional(),
	isolation: containerIsolation,
});
type Member = z.infer<typeof container>;
const inspectFormat = `{"id":{{json .Id}},"image":{{json .Image}},"name":{{json (index .Config.Labels "com.docker.compose.service")}},"approval":{{json (index .Config.Labels "io.hobo.approval")}},"state":{{json .State}},"restarts":{{json .RestartCount}},${isolationFormat}}`;

function isHealthy(member: Member | undefined) {
	return (
		member?.state.Status === "running" &&
		member.state.Health?.Status === "healthy"
	);
}

function canResume({ state: { Status: state, Health: health } }: Member) {
	return (
		state === "created" ||
		state === "exited" ||
		(state === "running" && health?.Status !== "unhealthy")
	);
}

function hasFailed(member: Member | undefined) {
	if (!member || member.state.Status === "created") return false;
	return (
		member.state.Status !== "running" ||
		member.state.Health?.Status === "unhealthy" ||
		(member.restarts ?? 0) > 0
	);
}

function describeFailure(name: string, member: Member | undefined) {
	if (!member || member.state.Status === "created")
		return `Service ${name} did not start`;
	if (member.state.Status !== "running")
		return `Service ${name} stopped before it became healthy`;
	return member.state.Health?.Status === "unhealthy"
		? `Service ${name} is unhealthy`
		: `Service ${name} timed out before it became healthy`;
}

type ContainerProject = Pick<
	LocalContainerPlan,
	"projectName" | "approval" | "digest"
>;

async function inspectProject(projectName: string, run = dockerCommand) {
	const ids = await run([
		"ps",
		"--all",
		"--quiet",
		"--no-trunc",
		...projectFilter(projectName),
	]);
	if (!ids) return [];
	const list = ids.split("\n");
	if (list.some((id) => !/^[a-f0-9]{64}$/u.test(id)))
		throw new Error("Local container identity is missing");
	const output = await run([
		"inspect",
		"--type",
		"container",
		"--format",
		inspectFormat,
		...list,
	]);
	return output.split("\n").map((row) => container.parse(JSON.parse(row)));
}

async function inspectNetworks(projectName: string, run = dockerCommand) {
	const ids = await run([
		"network",
		"ls",
		"--quiet",
		"--no-trunc",
		"--filter",
		`name=${projectName}_`,
	]);
	if (!ids) return [];
	const output = await run([
		"network",
		"inspect",
		"--format",
		networkFormat,
		...ids.split("\n"),
	]);
	return output.split("\n").map((row) => projectNetwork.parse(JSON.parse(row)));
}

function isEarlierApproval(member: Member, digest: string) {
	return (
		member.approval !== digest && /^sha256:[a-f0-9]{64}$/u.test(member.approval)
	);
}

async function inspectRunning(run = dockerCommand) {
	const listed = async () =>
		(await run(["ps", "--quiet", "--no-trunc"])).split("\n").filter(Boolean);
	const inspect = async (ids: readonly string[]) =>
		(
			await run([
				"inspect",
				"--type",
				"container",
				"--format",
				runningFormat,
				...ids,
			])
		)
			.split("\n")
			.map((row) => runningContainer.parse(JSON.parse(row)));
	const ids = await listed();
	if (!ids.length) return [];
	try {
		return await inspect(ids);
	} catch (error) {
		const found = await Promise.all(
			(await listed()).map((id) => inspect([id]).catch(() => id)),
		);
		const missed = found.filter(isJsonString);
		const stillRunning = missed.length ? await listed() : [];
		if (missed.some((id) => stillRunning.includes(id))) throw error;
		return found.flatMap((entry) => (isJsonString(entry) ? [] : entry));
	}
}

async function inspectImages(ids: readonly string[], run = dockerCommand) {
	const output = await run([
		"image",
		"inspect",
		"--format",
		imageFormat,
		...ids,
	]);
	return output.split("\n").map((row) => approvedImage.parse(JSON.parse(row)));
}

export async function inspectVolumes(projectName: string, run = dockerCommand) {
	const names = await run([
		"volume",
		"ls",
		"--quiet",
		"--filter",
		`name=${projectName}_`,
	]);
	if (!names) return [];
	const output = await run([
		"volume",
		"inspect",
		"--format",
		volumeFormat,
		...names.split("\n"),
	]);
	return output.split("\n").map((row) => projectVolume.parse(JSON.parse(row)));
}

function refuseMembers(refused: readonly Member[], problem: string) {
	const [first] = refused;
	if (!first) return;
	throw new LocalContainerQuarantineError({
		reason: `Service ${first.name || "without a name"} ${problem}`,
		commands: [
			`docker rm --force ${refused.map(({ id }) => id.slice(0, 12)).join(" ")}`,
			...recreateCommands,
		],
	});
}
const unapproved = "runs in a container that does not match its approval";

async function projectContainers(
	{ projectName, approval, digest }: ContainerProject,
	run = dockerCommand,
) {
	const list = await inspectProject(projectName, run);
	refuseMembers(
		list.filter(
			(member) =>
				member.approval !== digest ||
				member.image !== approval.images[member.name],
		),
		unapproved,
	);
	return list;
}

async function removableContainers(
	{ projectName, approval, digest }: ContainerProject,
	run = dockerCommand,
) {
	const list = await inspectProject(projectName, run);
	refuseMembers(
		list.filter(
			(member) =>
				!isEarlierApproval(member, digest) &&
				(member.approval !== digest ||
					member.image !== approval.images[member.name]),
		),
		unapproved,
	);
	return list;
}

function membersByName(list: readonly Member[]) {
	const result = new Map<string, Member>();
	for (const member of list) {
		if (result.has(member.name))
			throw new Error("Unexpected local container project membership");
		result.set(member.name, member);
	}
	return result;
}

export async function mountedVolumes(projectName: string, run = dockerCommand) {
	const ids = await run([
		"ps",
		"--all",
		"--quiet",
		"--no-trunc",
		...projectFilter(projectName),
	]);
	return ids ? volumesOf(ids.split("\n"), run) : [];
}

export async function volumesOf(
	containers: readonly string[],
	run = dockerCommand,
) {
	if (!containers.length) return [];
	const names = await run([
		"inspect",
		"--type",
		"container",
		"--format",
		'{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}',
		...containers,
	]);
	return [...new Set(names.split("\n").filter(Boolean))].sort();
}

async function listsProjectContainers(
	scope: readonly string[],
	projectName: string,
	run: typeof dockerCommand,
	engineSocket: string,
) {
	try {
		return (
			(await run([
				"ps",
				...scope,
				"--quiet",
				...projectFilter(projectName),
			])) !== ""
		);
	} catch (error) {
		if (!existsSync(engineSocket)) return false;
		throw error;
	}
}

export async function hasProjectContainers(
	projectName: string,
	run = dockerCommand,
	engineSocket = socketPath,
) {
	return listsProjectContainers(["--all"], projectName, run, engineSocket);
}

export async function runsProjectContainers(projectName: string) {
	return listsProjectContainers([], projectName, dockerCommand, socketPath);
}

export async function hasLocalInstallation(projectName: string) {
	return (
		(await hasLocalVolumes(projectName)) ||
		(await hasProjectContainers(projectName))
	);
}

export type LocalContainerHost = {
	readonly installed: typeof hasLocalInstallation;
	readonly verifyImages: (plan: LocalContainerPlan) => Promise<void>;
};

export async function removeLocalContainers(
	project: ContainerProject,
	run = dockerCommand,
) {
	if (!(await removableContainers(project, run)).length) return false;
	await run(
		[
			"compose",
			"--project-name",
			project.projectName,
			"down",
			"--timeout",
			"3",
		],
		undefined,
		60_000,
	);
	if ((await removableContainers(project, run)).length)
		throw new Error("Local container shutdown is incomplete");
	return true;
}

export async function removeProjectResources(
	projectName: string,
	run = dockerCommand,
) {
	const listed = async (args: readonly string[]) =>
		(await run(args)).split("\n").filter(Boolean);
	const name = ["--quiet", "--filter", `name=^${projectName}_`];
	const containers = await listed([
		"ps",
		"--all",
		"--quiet",
		...projectFilter(projectName),
	]);
	if (containers.length)
		await run(["rm", "--force", ...containers], undefined, 60_000);
	const networks = await listed(["network", "ls", ...name]);
	if (networks.length) await run(["network", "rm", ...networks]);
	const volumes = await listed(["volume", "ls", ...name]);
	if (volumes.length)
		await run(["volume", "rm", ...volumes], undefined, 60_000);
}

async function refuseContainerDrift(
	plan: LocalContainerPlan,
	containers: readonly Member[],
	run: typeof dockerCommand,
) {
	const { approval, projectName } = plan;
	const [networks, volumes, images, running] = await Promise.all([
		inspectNetworks(projectName, run),
		inspectVolumes(projectName, run),
		inspectImages(
			Object.values(approval.images).flatMap((id) => id ?? []),
			run,
		),
		inspectRunning(run),
	]);
	const drift = containerDrift(plan, {
		containers,
		networks,
		volumes,
		images,
		running,
	});
	if (drift) throw new LocalContainerQuarantineError(drift);
}

function onSnapshot(member: Member, snapshot: string): Member {
	const parent = `${dirname(snapshot)}/`;
	const mounts = member.isolation.mounts?.map((mount) => {
		const [earlier = "", ...path] = mount.Source?.startsWith(parent)
			? mount.Source.slice(parent.length).split("/")
			: [];
		return mount.Type === "bind" && /^[a-f0-9]{64}$/u.test(earlier)
			? { ...mount, Source: join(snapshot, ...path) }
			: mount;
	});
	return { ...member, isolation: { ...member.isolation, mounts } };
}

export async function refuseProjectDrift(
	plan: LocalContainerPlan,
	snapshot: string,
	run = dockerCommand,
) {
	const members = await projectContainers(plan, run);
	await refuseContainerDrift(
		plan,
		members.map((member) => onSnapshot(member, snapshot)),
		run,
	);
}

export function localContainerControl(
	project: ContainerProject,
	run = dockerCommand,
) {
	const list = () => projectContainers(project, run);
	const compose = (args: readonly string[], signal?: AbortSignal) => {
		signal?.throwIfAborted();
		return run(
			["compose", "--project-name", project.projectName, ...args],
			undefined,
			270_000,
			signal,
		);
	};
	async function start(signal?: AbortSignal) {
		await list();
		await compose(["start"], signal);
		const deadline = Date.now() + 240_000;
		for (;;) {
			signal?.throwIfAborted();
			const members = await list();
			const pending = members.filter((member) => !isHealthy(member));
			if (members.length && !pending.length) return;
			const failed = pending.find(
				({ state }) =>
					state.Status !== "running" || state.Health?.Status !== "starting",
			);
			if (!members.length || failed || Date.now() > deadline)
				throw new LocalContainerStartError(
					describeFailure(
						(failed ?? pending[0])?.name ?? "containers",
						failed ?? pending[0],
					),
				);
			await setTimeout(1000);
		}
	}
	return {
		async members() {
			return (await list()).map(({ id, name, state }) => ({
				id,
				name,
				status: state.Status,
				health: state.Health?.Status,
				startedAt: state.StartedAt,
			}));
		},
		async pause() {
			await list();
			await compose(["stop", "--timeout", "10"]);
		},
		resume: start,
		async restart() {
			const present = new Set((await list()).map(({ name }) => name));
			const missing = Object.keys(project.approval.images).filter(
				(name) => !present.has(name),
			);
			if (missing.length)
				throw new Error(
					`No container is left for ${missing.join(", ")}. Run \`hobo down\`, then \`hobo up\`. Stored data is kept`,
				);
			await compose(["stop", "--timeout", "10"]);
			await start();
		},
		async retry(signal?: AbortSignal) {
			const failed = (await list()).filter(
				({ state }) =>
					state.Status === "running" && state.Health?.Status === "unhealthy",
			);
			if (failed.length)
				await compose(
					[
						"restart",
						"--no-deps",
						"--timeout",
						"10",
						...failed.map(({ name }) => name),
					],
					signal,
				);
			await start(signal);
		},
	};
}

export function localContainerEngine(
	input: LocalContainerPlan,
	snapshot: string,
	secrets: Record<string, string>,
	transport: { run: typeof dockerCommand; status: typeof loopbackStatus } = {
		run: dockerCommand,
		status: loopbackStatus,
	},
	trialId?: string,
) {
	const trialLabels =
		trialId === undefined ? undefined : { [TRIAL_LABEL]: trialId };
	const { projectName, plan, endpoint, approval, digest } = input;
	const primaryUrl = `http://127.0.0.1:${endpoint.port}`;
	const services = Object.fromEntries(
		Object.entries(plan.services).map(([name, spec]) => {
			const environment = Object.fromEntries(
				Object.entries(spec.environment ?? {}).map(([key, value]) => [
					key,
					value.replace(
						/\$\{([A-Z][A-Z0-9_]*)\}/gu,
						(_match, variable: string) => {
							if (variable === "COMPOSE_PROJECT_NAME") return projectName;
							const secret = secrets[variable];
							if (
								!Object.hasOwn(approval.secrets, variable) ||
								!secret ||
								!/^[a-zA-Z0-9+/=]+$/u.test(secret)
							)
								throw new Error("Missing local owner entry");
							return secret;
						},
					),
				]),
			);
			return [
				name,
				{
					...spec,
					image: approval.images[name],
					environment,
					cgroup: "private",
					labels: { "io.hobo.approval": digest, ...trialLabels },
				},
			];
		}),
	);
	const labelled = <T extends object>(spec: T) =>
		trialLabels === undefined ? spec : { ...spec, labels: trialLabels };
	const adopted = new Set(approval.destination?.adoptedVolumes);
	const volumes = Object.fromEntries(
		Object.entries(plan.volumes).map(([key, spec]) => [
			key,
			adopted.has(key)
				? { external: true, name: `${projectName}_${key}` }
				: labelled(spec),
		]),
	);
	const config = JSON.stringify({
		...plan,
		networks: Object.fromEntries(
			Object.entries(plan.networks).map(([key, spec]) => [key, labelled(spec)]),
		),
		services,
		volumes,
	});
	const compose = (args: string[], timeout: number, signal?: AbortSignal) =>
		transport.run(
			[
				"compose",
				"--env-file",
				"/dev/null",
				"--project-directory",
				snapshot,
				"--project-name",
				projectName,
				"--file",
				"-",
				...args,
			],
			config,
			timeout,
			signal,
		);
	let active: ReturnType<typeof membersByName> | undefined;
	function refuseReplaced(current: readonly Member[]) {
		refuseMembers(
			current.filter(({ id, name }) => active && active.get(name)?.id !== id),
			"runs in a replaced container",
		);
	}
	async function refuseDrift(current: readonly Member[]) {
		refuseReplaced(current);
		await refuseContainerDrift(input, current, transport.run);
	}
	async function probe() {
		const found = await projectContainers(input, transport.run);
		await refuseDrift(found);
		const current = membersByName(found);
		if (
			current.size !== Object.keys(services).length ||
			Array.from(current.values()).some((member) => !isHealthy(member))
		)
			throw new Error("Local container readiness changed");
		const status = await transport.status(
			primaryUrl,
			new URL(approval.publicOrigin ?? primaryUrl).host,
		);
		if (status < 200 || status >= 400)
			throw new Error("Local container HTTP readiness failed");
		active = current;
		return { status, body: "" };
	}
	const resumableMembers = async () =>
		(await projectContainers(input, transport.run)).map((member) =>
			onSnapshot(member, snapshot),
		);
	async function refuseUnownedVolumes() {
		const existing = await inspectVolumes(projectName, transport.run);
		for (const key of Object.keys(plan.volumes)) {
			const volume = existing.find(
				({ name }) => name === `${projectName}_${key}`,
			);
			if (volume && !adopted.has(key) && volume.project !== projectName)
				throw new LocalContainerStartError(
					`Volume ${key} has an unknown owner`,
					unknownVolumeOwner(volume.name),
				);
		}
	}
	async function removeUnusableLeftovers() {
		const leftovers = await inspectProject(projectName, transport.run);
		if (leftovers.some((member) => isEarlierApproval(member, digest)))
			throw new LocalContainerStartError(
				"Containers from an earlier approval of this Bindle remain",
				"Stored data was kept. Run `hobo down`, then `hobo up` to retry",
			);
		const found = await resumableMembers();
		await refuseDrift(found);
		const unusable = found.filter(
			(member) =>
				!canResume(member) ||
				found.some(({ id, name }) => name === member.name && id !== member.id),
		);
		if (unusable.length)
			await transport.run(
				["rm", "--force", ...unusable.map(({ id }) => id)],
				undefined,
				30_000,
			);
	}
	async function startFailure() {
		const current = new Map(
			(await projectContainers(input, transport.run)).map((member) => [
				member.name,
				member,
			]),
		);
		const pending = Object.entries(plan.services).filter(
			([name]) => !isHealthy(current.get(name)),
		);
		const pendingNames = new Set(pending.map(([name]) => name));
		const causes = pending.filter(
			([, spec]) =>
				!Object.keys(spec.depends_on ?? {}).some((name) =>
					pendingNames.has(name),
				),
		);
		return new LocalContainerUnhealthyError(
			causes.length
				? causes
						.map(([name]) => describeFailure(name, current.get(name)))
						.join(". ")
				: `Service ${endpoint.name} did not pass its local HTTP check`,
			pendingNames,
			causes.some(([name]) => hasFailed(current.get(name))),
		);
	}
	async function close() {
		refuseReplaced(await projectContainers(input, transport.run));
		await compose(["down", "--timeout", "3"], 60_000);
		if ((await projectContainers(input, transport.run)).length)
			throw new Error("Local container shutdown is incomplete");
	}
	async function rollBack(drift: LocalContainerQuarantineError | undefined) {
		const failure = drift
			? interruptedByDrift(drift.drift)
			: await startFailure().catch(() => undefined);
		try {
			await close();
		} catch (cause) {
			if (cause instanceof LocalContainerQuarantineError)
				throw interruptedByDrift(cause.drift);
			if (!failure) throw cause;
			throw new LocalContainerStartError(
				failure.reason,
				"Stored data was kept, but its containers could not be removed. Run `hobo down`, then `hobo up` to retry",
				{ cause },
			);
		}
		return (
			failure ??
			new LocalContainerStartError(
				"The local containers did not become healthy",
			)
		);
	}
	return {
		primaryUrl,
		close,
		check: async () =>
			probe().then(
				() => true,
				(error) => {
					if (error instanceof LocalContainerQuarantineError) throw error;
					return false;
				},
			),
		async start(
			report: (phase: LocalWorkerPhase) => void = () => undefined,
			signal?: AbortSignal,
		) {
			let owned = false;
			try {
				signal?.throwIfAborted();
				await verifyLocalImages(input, transport.run);
				await refuseUnownedVolumes();
				await removeUnusableLeftovers();
				owned = true;
				report("Starting");
				signal?.throwIfAborted();
				await compose(
					[
						"up",
						"--detach",
						"--wait",
						"--wait-timeout",
						"150",
						"--no-build",
						"--pull",
						"never",
					],
					270_000,
					signal,
				);
				report("Checking");
				const ready = await probe();
				signal?.throwIfAborted();
				return ready;
			} catch (error) {
				if (signal?.aborted) {
					if (!owned) await refuseDrift(await resumableMembers());
					await close();
					throw error;
				}
				if (!owned) throw error;
				throw await rollBack(
					error instanceof LocalContainerQuarantineError ? error : undefined,
				);
			}
		},
	};
}
