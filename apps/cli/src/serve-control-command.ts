import { resolve } from "node:path";
import type { VerbFlags } from "@hobo/cli-shell";
import {
	type CommandModule,
	type CommandResult,
	UsageError,
	type YardRuntime,
} from "@hobo/commands";
import type { EventStore } from "@hobo/core";
import {
	type ControlApiServerOptions,
	createControlApiServer,
} from "@hobo/ui-control-api";
import { defaultHoboHome } from "./bare-metal-yard.js";
import type { startCdServer } from "./cd-serve.js";
import { topologyFilesOf } from "./cd-topology.js";
import { resolveAgentPrincipal } from "./credential-presenter.js";
import { isDefaultHome } from "./hobo-home.js";
import type { HostingServer, serveHosting } from "./hosting-host.js";
import { openLocalApplication } from "./local-application.js";
import { deployWithUp } from "./local-installation.js";
import type { LocalTrialReader } from "./local-trial.js";
import { portInUse } from "./loopback-server.js";
import type { OwnerStoreEntries } from "./owner-store-session.js";
import type { TrialSweepReport } from "./trial-sweep.js";

export type ControlMounts = Pick<
	ControlApiServerOptions,
	Extract<keyof ControlApiServerOptions, "operations" | "projects" | "console">
>;

export async function startControlServer(
	listener: Pick<ControlApiServerOptions, "hoboHome" | "host" | "port">,
	mounts: ControlMounts = {},
) {
	const selected = { ...mounts };
	const known = ["operations", "projects", "console"];
	if (Object.keys(selected).some((mount) => !known.includes(mount)))
		throw new UsageError("Unknown control API mount", [
			"Only operations, project readers and the console may be mounted.",
		]);
	return createControlApiServer({ ...selected, ...listener });
}

export interface ServeControlCommandDeps {
	readonly controlMounts?: ControlMounts;
	readonly ownerEntries?: ((cwd: string) => OwnerStoreEntries) | undefined;
	readonly env?: NodeJS.ProcessEnv;
	readonly ownerPresent?: boolean;
	readonly hoboHome?: string;
	readonly port?: number;
	readonly host?: string;
	readonly once?: boolean;
	readonly log?: (line: string) => void;
	readonly sweepTrials?: (
		signal: AbortSignal,
		report: (report: TrialSweepReport) => void,
	) => Promise<void>;
	readonly trialOf?: LocalTrialReader;
	readonly trialRuntime?: YardRuntime | undefined;
	readonly sweepIntervalMs?: number;
	readonly hostOwnsTrialStore?: boolean;
	readonly deployments?: Pick<EventStore, "read">;
	readonly builtInProviders?: readonly string[];
	readonly serveHosting?: typeof serveHosting;
	readonly teardownRuntime?: YardRuntime | undefined;
	readonly serveCd?: (input: {
		readonly env: NodeJS.ProcessEnv;
		readonly hoboHome: string;
		readonly releaseHome?: string;
		readonly cwd: string;
		readonly simulate: boolean;
		readonly host: string;
		readonly port: number;
		readonly log: (line: string) => void;
		readonly topologyFiles?: readonly string[];
	}) => Promise<
		| {
				readonly ok: true;
				readonly url: string;
				readonly port: number;
				reload?(): Promise<void>;
				close(): Promise<void>;
		  }
		| {
				readonly ok: false;
				readonly code: string;
				readonly message: string;
				readonly remediation: readonly string[];
		  }
	>;
}

async function defaultServeCd(
	input: Parameters<NonNullable<ServeControlCommandDeps["serveCd"]>>[0],
): ReturnType<NonNullable<ServeControlCommandDeps["serveCd"]>> {
	if (input.env.HOBO_CD_RELEASE_HOST !== undefined) {
		if (!input.simulate && input.env.HOBO_CD_RELEASE_HOST === "enabled") {
			const { serveProductionCd } = await import("./cd-production-host.js");
			const server = await serveProductionCd(input).catch(() => undefined);
			if (server)
				return {
					ok: true,
					url: server.url,
					port: server.port,
					close: server.close,
					reload: server.reload,
				};
		}
		return {
			ok: false,
			code: "cd-operator-host-refused",
			message: "The authenticated release host could not start.",
			remediation: [
				"Use HOBO_CD_RELEASE_HOST=enabled without --simulate. Verify the owner's session, operator grants, HTTPS identity and release bindings.",
			],
		};
	}
	const { openCdRuntime } = await import("./cd-runtime.js");
	const { withOwnerJournalFleet } = await import("./cd-owner-journal.js");
	const { lazyOwnerCredentials } = await import("./cd-owner-credentials.js");
	const journal = await withOwnerJournalFleet(input.env, input.cwd);
	const owner = lazyOwnerCredentials(input);
	let server: Awaited<ReturnType<typeof startCdServer>> | undefined;
	try {
		const runtime = await openCdRuntime({
			env: journal.env,
			credentials: owner.credentials,
			...(journal.readSecret !== undefined
				? { readSecret: journal.readSecret }
				: undefined),
			home: input.hoboHome,
			releaseHome: input.releaseHome ?? input.hoboHome,
			cwd: input.cwd,
			simulate: input.simulate,
			...(input.topologyFiles
				? { topologyFiles: input.topologyFiles }
				: undefined),
		});
		if (!runtime.ok) {
			const first = runtime.reasons[0];
			return {
				ok: false,
				code: first?.code ?? "cd-serve-refused",
				message: first?.message ?? "the CD runtime could not be composed",
				remediation: runtime.reasons.map((r) => r.remediation),
			};
		}
		const { startCdServer } = await import("./cd-serve.js");
		server = await startCdServer({
			runtime: runtime.value,
			host: input.host,
			port: input.port,
			log: input.log,
		});
	} finally {
		if (!server) await owner.close(input.log);
	}
	if (!input.simulate) {
		const { onCallCredentialWarning } = await import("./cd-on-call.js");
		void onCallCredentialWarning(input.env, owner.credentials).then(
			(warning) => warning && input.log(warning),
		);
	}
	const { url, port, close } = server;
	return {
		ok: true,
		url,
		port,
		async close() {
			try {
				await close();
			} finally {
				await owner.close(input.log);
			}
		},
	};
}

const TRIAL_SWEEP_INTERVAL_MS = 60_000;

async function reportTrialSweep(
	sweep: NonNullable<ServeControlCommandDeps["sweepTrials"]>,
	signal: AbortSignal,
	log: (line: string) => void,
) {
	try {
		await sweep(signal, (report) =>
			log(
				"error" in report
					? `hobo trials: ${report.deploymentRef} could not be checked (${report.error})`
					: `hobo trials: ${report.deploymentRef} cleanup ${report.outcome} for ${report.subjectRef}: ${report.reason}`,
			),
		);
	} catch (error) {
		log(
			`hobo trials: the sweep failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function startTrialSweeps(
	{
		sweepTrials,
		sweepIntervalMs = TRIAL_SWEEP_INTERVAL_MS,
	}: ServeControlCommandDeps,
	log: (line: string) => void,
) {
	if (sweepTrials === undefined) return async () => {};
	const stop = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running: Promise<void> = Promise.resolve();
	const run = () => {
		running = reportTrialSweep(sweepTrials, stop.signal, log).then(() => {
			if (!stop.signal.aborted) timer = setTimeout(run, sweepIntervalMs);
		});
	};
	run();
	return async () => {
		stop.abort();
		clearTimeout(timer);
		await running;
	};
}

export function createServeControlCommand(
	deps: ServeControlCommandDeps = {},
): CommandModule<"serve"> {
	return {
		implemented: true,
		async run({ args, flags }) {
			const env = deps.env ?? process.env;
			const target = args[0] ?? "control";
			if (target === "cd") return serveCd(deps, flags, env);
			if (target === "console") return serveConsole(deps, flags, env);
			if (target === "hosting") return serveHostingTarget(deps, flags, env);
			if (target !== "control") {
				return {
					ok: false,
					code: "HOBO_SERVE_USAGE",
					message: `hobo serve: unknown target '${target}' (supported: control, cd, console, hosting)`,
					remediation: [
						"hobo serve control [--port 8790]",
						"hobo serve cd [--port 8791] [--host 127.0.0.1] [--simulate]",
						"hobo serve console --config <file> [--port 8792] [--host 127.0.0.1]",
						"hobo serve hosting [--port 8792] [--host 127.0.0.1]",
					],
					data: {
						usage: "hobo serve control [--port 8790]",
					},
				};
			}
			const hoboHome =
				deps.hoboHome ?? (flags.home ? flags.home : defaultHoboHome(env));
			const ownsTrials =
				deps.hostOwnsTrialStore === true || isDefaultHome(hoboHome, env);
			const port =
				deps.port ??
				(flags.port != null
					? Number(flags.port)
					: Number(env.HOBO_CONTROL_PORT ?? 8790));
			const host = deps.host ?? flags.host ?? "127.0.0.1";
			const log = deps.log ?? ((line: string) => console.error(line));
			const local =
				deps.controlMounts || host !== "127.0.0.1"
					? undefined
					: await openLocalApplication(
							{
								projectDir: flags.cwd,
								hoboHome,
								report: log,
								trialOf: deps.trialOf,
								ownerEntries: deps.ownerEntries,
								ownerPresent:
									deps.ownerPresent ??
									(process.stderr.isTTY === true &&
										resolveAgentPrincipal(env) === null),
							},
							undefined,
							undefined,
							deployWithUp(deps.ownerEntries, deps.trialRuntime),
						).catch((error: Error) => {
							log(
								`hobo serve control: the operations page of this project is unavailable. ${error.message}`,
							);
							return undefined;
						});
			let bound: Awaited<ReturnType<typeof startControlServer>>;
			try {
				bound = await startControlServer(
					{
						hoboHome,
						host,
						port: Number.isFinite(port) ? port : 8790,
					},
					deps.controlMounts ??
						(local ? { operations: local.operations } : undefined),
				);
			} catch (error) {
				await local?.close();
				throw error instanceof Error &&
					"code" in error &&
					error.code === "EADDRINUSE"
					? portInUse(port)
					: error;
			}
			const server = {
				url: bound.url,
				port: bound.port,
				close: async () => {
					await Promise.all([bound.close(), local?.close()]);
				},
			};
			log(
				`hobo serve control: ${server.url} (HOBO_HOME=${hoboHome}) yard=/v1/yard/snapshot stream=/v1/yard/stream`,
			);
			if (local) log(local.invitation(server.port));

			if (deps.once ?? flags.once === true) {
				await server.close();
				return {
					ok: true,
					message: `hobo serve control: bound ${server.url}`,
					data: { url: server.url, port: server.port, hoboHome },
				};
			}

			if (!ownsTrials && deps.sweepTrials !== undefined)
				log(
					"hobo trials: not checked, because --home names a different home than HOBO_HOME",
				);
			const stopSweeps = ownsTrials
				? startTrialSweeps(deps, log)
				: async () => {};

			await new Promise<void>((settled, reject) => {
				const stop = () => {
					process.removeListener("SIGINT", stop);
					process.removeListener("SIGTERM", stop);
					void Promise.all([stopSweeps(), server.close()]).then(
						() => settled(),
						reject,
					);
				};
				process.once("SIGINT", stop);
				process.once("SIGTERM", stop);
			});
			return {
				ok: true,
				message: `hobo serve control: stopped`,
				data: { url: server.url },
			};
		},
	};
}

async function serveCd(
	deps: ServeControlCommandDeps,
	flags: VerbFlags<"serve">,
	env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
	const hoboHome =
		deps.hoboHome ?? (flags.home ? flags.home : defaultHoboHome(env));
	const port =
		deps.port ??
		(flags.port != null
			? Number(flags.port)
			: Number(env.HOBO_CD_PORT ?? 8791));
	const host = deps.host ?? flags.host ?? "127.0.0.1";
	const log = deps.log ?? ((line: string) => console.error(line));
	const simulate = flags.subcommandOptions?.simulate === true;
	const started = await (deps.serveCd ?? defaultServeCd)({
		env,
		hoboHome,
		releaseHome: deps.hoboHome ?? defaultHoboHome(env),
		cwd: flags.cwd,
		simulate,
		host,
		port: Number.isFinite(port) ? port : 8791,
		log,
		topologyFiles: topologyFilesOf(flags.subcommandOptions ?? {}, env),
	});
	if (!started.ok)
		return {
			ok: false,
			status: "refused",
			code: started.code,
			message: `hobo serve cd: ${started.message}`,
			remediation: [...started.remediation],
			data: { target: "cd", simulated: simulate },
		};
	if (deps.once ?? flags.once === true) {
		await started.close();
		return {
			ok: true,
			code: "HOBO_SERVE_CD_BOUND",
			message: `hobo serve cd: bound ${started.url}`,
			data: {
				url: started.url,
				port: started.port,
				hoboHome,
				simulated: simulate,
			},
		};
	}
	await new Promise<void>((resolve, reject) => {
		const refresh = () => {
			void started.reload?.().then(
				() => log("hobo serve cd: reloaded owner enrollment"),
				() =>
					log(
						"hobo serve cd: reload refused. Check enrollment, listener health and journal access.",
					),
			);
		};
		if (started.reload) process.on("SIGHUP", refresh);
		const stop = () => {
			process.removeListener("SIGHUP", refresh);
			process.removeListener("SIGINT", stop);
			process.removeListener("SIGTERM", stop);
			void started.close().then(resolve, reject);
		};
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
	});
	return {
		ok: true,
		code: "HOBO_SERVE_CD_STOPPED",
		message: "hobo serve cd: drained and stopped",
		data: { url: started.url, simulated: simulate },
	};
}

async function serveConsole(
	deps: ServeControlCommandDeps,
	flags: VerbFlags<"serve">,
	env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
	const configPath = flags.subcommandOptions?.config;
	const { deployments, builtInProviders } = deps;
	if (
		configPath === undefined ||
		deployments === undefined ||
		builtInProviders === undefined
	)
		throw new UsageError("hobo serve console needs its configuration", [
			"Pass --config <file>. The file is described under Hosted console in apps/cli/README.md.",
		]);
	const hoboHome =
		deps.hoboHome ?? (flags.home ? flags.home : defaultHoboHome(env));
	if (!isDefaultHome(hoboHome, env))
		throw new UsageError("hobo serve console reads one HoBo home", [
			"Set HOBO_HOME to the home that holds the deployments, and leave out --home.",
		]);
	const log = deps.log ?? ((line: string) => console.error(line));
	const port = deps.port ?? Number(flags.port ?? 8792);
	const { openConsoleHost } = await import("./console-host.js");
	const { lazyOwnerCredentials } = await import("./cd-owner-credentials.js");
	const owner = lazyOwnerCredentials({ cwd: flags.cwd, env });
	const hosted = await openConsoleHost({
		configPath: resolve(flags.cwd, configPath),
		hoboHome,
		deployments,
		builtInProviders,
		runtime: deps.teardownRuntime,
		credentials: owner.credentials,
		report: ({ message }) => log(`hobo serve console: ${message}`),
	});
	const close = async (bound?: { close(): Promise<void> }) => {
		await bound?.close();
		await hosted.close();
		await owner.close(log);
	};
	const bound = await startControlServer(
		{ hoboHome, port, host: deps.host ?? flags.host ?? "127.0.0.1" },
		{ console: hosted.mount },
	).catch(async (error: NodeJS.ErrnoException) => {
		await close();
		throw error.code === "EADDRINUSE" ? portInUse(port) : error;
	});
	const { origin } = hosted.mount;
	log(`hobo serve console: ${origin}/console on ${bound.url}`);
	const once = deps.once ?? flags.once === true;
	if (!once)
		await new Promise<void>((stopped) => {
			const stop = () => {
				process.removeListener("SIGINT", stop);
				process.removeListener("SIGTERM", stop);
				stopped();
			};
			process.once("SIGINT", stop);
			process.once("SIGTERM", stop);
		});
	await close(bound);
	return {
		ok: true,
		message: `hobo serve console: ${once ? "bound" : "stopped"}`,
		data: { url: bound.url, port: bound.port, origin },
	};
}

async function serveHostingTarget(
	deps: ServeControlCommandDeps,
	flags: VerbFlags<"serve">,
	env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
	const log = deps.log ?? ((line: string) => console.error(line));
	const { HostingHostRefusal, serveHosting } = await import(
		"./hosting-host.js"
	);
	const port = deps.port ?? Number(flags.port ?? 8792);
	let server: HostingServer;
	try {
		server = await (deps.serveHosting ?? serveHosting)({
			cwd: flags.cwd,
			env,
			hoboHome:
				deps.hoboHome ?? (flags.home ? flags.home : defaultHoboHome(env)),
			host: deps.host ?? flags.host ?? "127.0.0.1",
			port,
			log,
		});
	} catch (error) {
		if (error instanceof HostingHostRefusal)
			return {
				ok: false,
				status: "refused",
				code: error.code,
				message: `hobo serve hosting: ${error.message}`,
				remediation: [error.remediation],
				data: { target: "hosting" },
			};
		throw error instanceof Error &&
			"code" in error &&
			error.code === "EADDRINUSE"
			? portInUse(port)
			: error;
	}
	const data = { url: server.url, port: server.port };
	log(`hobo serve hosting: ${server.url} plan=/v1/ci/plan ready=/readyz`);
	if (!(deps.once ?? flags.once === true))
		await new Promise<void>((stopped) => {
			const stop = () => {
				process.removeListener("SIGINT", stop);
				process.removeListener("SIGTERM", stop);
				stopped();
			};
			process.once("SIGINT", stop);
			process.once("SIGTERM", stop);
		});
	await server.close();
	return {
		ok: true,
		code: "HOBO_SERVE_HOSTING_STOPPED",
		message: `hobo serve hosting: stopped ${server.url}`,
		data,
	};
}
