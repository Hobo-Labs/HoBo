import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { z } from "zod";
import { type LocalContainerPlan, socketPath } from "./local-container-plan.js";
import type { LocalWorkerPhase } from "./local-start-phase.js";

export class LocalContainerStartError extends Error {
	constructor(
		readonly reason: string,
		next = "Stored data was kept. Run `hobo up` again to retry",
		options?: ErrorOptions,
	) {
		super(`${reason}. ${next}.`, options);
	}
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
export async function hasLocalVolumes(projectName: string) {
	return (
		(await dockerCommand([
			"volume",
			"ls",
			...projectFilter(projectName),
			"--quiet",
		])) !== ""
	);
}
const container = z.strictObject({
	id: z.string().regex(/^[a-f0-9]{64}$/u),
	image: z.string(),
	name: z.string(),
	approval: z.string(),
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
	}),
});
type Member = z.infer<typeof container>;
const inspectFormat =
	'{"id":{{json .Id}},"image":{{json .Image}},"name":{{json (index .Config.Labels "com.docker.compose.service")}},"approval":{{json (index .Config.Labels "io.hobo.approval")}},"state":{{json .State}}}';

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

function isEarlierApproval(member: Member, digest: string) {
	return (
		member.approval !== digest && /^sha256:[a-f0-9]{64}$/u.test(member.approval)
	);
}

async function projectContainers(
	{ projectName, approval, digest }: ContainerProject,
	run = dockerCommand,
) {
	const list = await inspectProject(projectName, run);
	if (
		list.some(
			(member) =>
				member.approval !== digest ||
				member.image !== approval.images[member.name],
		)
	)
		throw new Error("Unexpected local container project membership");
	return list;
}

async function removableContainers(
	{ projectName, approval, digest }: ContainerProject,
	run = dockerCommand,
) {
	const list = await inspectProject(projectName, run);
	if (
		list.some(
			(member) =>
				!isEarlierApproval(member, digest) &&
				(member.approval !== digest ||
					member.image !== approval.images[member.name]),
		)
	)
		throw new Error("Unexpected local container project membership");
	return list;
}

async function members(project: ContainerProject, run = dockerCommand) {
	const result = new Map<string, Member>();
	for (const member of await projectContainers(project, run)) {
		if (result.has(member.name))
			throw new Error("Unexpected local container project membership");
		result.set(member.name, member);
	}
	return result;
}

export async function hasProjectContainers(
	projectName: string,
	run = dockerCommand,
	engineSocket = socketPath,
) {
	try {
		return (
			(await run(["ps", "--all", "--quiet", ...projectFilter(projectName)])) !==
			""
		);
	} catch (error) {
		if (!existsSync(engineSocket)) return false;
		throw error;
	}
}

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

export function localContainerEngine(
	input: LocalContainerPlan,
	snapshot: string,
	secrets: Record<string, string>,
	transport: { run: typeof dockerCommand; fetch: typeof fetch } = {
		run: dockerCommand,
		fetch,
	},
) {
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
					labels: { "io.hobo.approval": digest },
				},
			];
		}),
	);
	const config = JSON.stringify({ ...plan, services });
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
	let active: Awaited<ReturnType<typeof members>> | undefined;
	async function probe() {
		const current = await members(input, transport.run);
		const external = current.get(endpoint.name);
		if (
			!external ||
			current.size !== Object.keys(services).length ||
			Array.from(current.values()).some(
				(member) =>
					!isHealthy(member) ||
					(active && active.get(member.name)?.id !== member.id),
			)
		)
			throw new Error("Local container readiness changed");
		const address = await transport.run([
			"port",
			external.id,
			`${endpoint.port}/tcp`,
		]);
		if (address !== `127.0.0.1:${endpoint.port}`)
			throw new Error("Local container port binding changed");
		const response = await transport.fetch(primaryUrl, {
			redirect: "manual",
			signal: AbortSignal.timeout(3000),
		});
		await response.body?.cancel();
		if (response.status < 200 || response.status >= 400)
			throw new Error("Local container HTTP readiness failed");
		active = current;
		return { status: response.status, body: "" };
	}
	async function removeUnusableLeftovers() {
		const leftovers = await inspectProject(projectName, transport.run);
		if (leftovers.some((member) => isEarlierApproval(member, digest)))
			throw new LocalContainerStartError(
				"Containers from an earlier approval of this Bindle remain",
				"Stored data was kept. Run `hobo down`, then `hobo up` to retry",
			);
		const found = await projectContainers(input, transport.run);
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
		return new LocalContainerStartError(
			causes.length
				? causes
						.map(([name]) => describeFailure(name, current.get(name)))
						.join(". ")
				: `Service ${endpoint.name} did not pass its local HTTP check`,
		);
	}
	async function close() {
		const current = await projectContainers(input, transport.run);
		if (
			active &&
			current.some((member) => active?.get(member.name)?.id !== member.id)
		)
			throw new Error("Local container identity changed before shutdown");
		await compose(["down", "--timeout", "3"], 60_000);
		if ((await projectContainers(input, transport.run)).length)
			throw new Error("Local container shutdown is incomplete");
	}
	async function rollBack() {
		const failure = await startFailure().catch(() => undefined);
		try {
			await close();
		} catch (cause) {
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
				() => false,
			),
		async start(
			report: (phase: LocalWorkerPhase) => void = () => undefined,
			signal?: AbortSignal,
		) {
			let owned = false;
			try {
				signal?.throwIfAborted();
				await verifyLocalImages(input, transport.run);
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
					await close();
					throw error;
				}
				throw owned ? await rollBack() : error;
			}
		},
	};
}
