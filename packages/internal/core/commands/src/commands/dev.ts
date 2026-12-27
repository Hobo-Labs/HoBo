import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { NoBindleError } from "@hobo/cli-shell";
import { CodegenError, defaultCodegenLayout, runCodegen } from "@hobo/codegen";
import { readInput } from "@hobo/core/input";
import { checkPortNumber } from "@hobo/core/input-schemas";
import { componentHostExecution, withExecution } from "../cloud/execution.js";
import { loadProjectManifest } from "../cloud/manifest.js";
import { deploymentIdFor } from "../cloud/project-id.js";
import { stubResult } from "../cloud/stub.js";
import {
	bootLocalCamp,
	DEV_COLD_BUDGET_MS,
	type DevRuntime,
} from "../dev/local-camp.js";
import type { CommandModule } from "../shell/registry.js";
import { codegenFailure } from "./codegen-failure.js";

export interface DevServeResult {
	readonly primaryUrl: string;
	readonly bindleName: string;
	readonly campId: string;
	readonly yardName: string;
	readonly providerId: string;
	readonly endpoints: readonly {
		readonly resourceName: string;
		readonly kind: string;
		readonly url: string;
		readonly port: number | null;
		readonly external: boolean;
		readonly serviceDiscoveryKey: string;
	}[];
	readonly exposedEndpoints?: readonly {
		readonly resourceName: string;
		readonly kind: string;
		readonly url: string;
		readonly port: number | null;
		readonly external: boolean;
		readonly serviceDiscoveryKey: string;
	}[];
	readonly serviceDiscovery: Readonly<Record<string, string>>;
	readonly bindleEnv?: Readonly<Record<string, string>>;
	readonly namedEndpoints?: readonly {
		readonly resourceName: string;
		readonly hostname: string;
		readonly url: string;
		readonly backendUrl: string;
		readonly mode: "local" | "overlay";
		readonly external: boolean;
		readonly serviceDiscoveryKey: string;
	}[];
	readonly primaryNamedUrl?: string | null;
	readonly componentHost?: string;
	readonly probe: { readonly status: number; readonly body: string };
	readonly close: () => Promise<void>;
	readonly waitUntilStopped: () => Promise<void>;
}

export interface DevCommandDeps {
	readonly isWritable?: (projectDir: string) => boolean;
	readonly runtime?: DevRuntime;
	readonly resolveRuntime?: (projectDir: string) => Promise<DevRuntime | null>;
	readonly serveProject?: (input: {
		readonly projectDir: string;
		readonly port?: number;
		readonly once: boolean;
		readonly emitProgress: (message: string) => void;
	}) => Promise<DevServeResult>;
}

const CODEGEN_LOCK_WAIT_MS = 10_000;

function hasWriteAccess(projectDir: string): boolean {
	try {
		accessSync(projectDir, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

async function generatedRuntimeError(
	projectDir: string,
	emitProgress: (message: string) => void,
	isWritable: (projectDir: string) => boolean,
): Promise<CodegenError | undefined> {
	if (!existsSync(join(projectDir, defaultCodegenLayout().files.manifest)))
		return undefined;
	if (!isWritable(projectDir)) {
		emitProgress(
			"hobo dev: the project is read-only, so the generated runtime is not checked. Run `hobo codegen --check` where it is writable.",
		);
		return undefined;
	}
	const deadline = Date.now() + CODEGEN_LOCK_WAIT_MS;
	for (;;) {
		try {
			await runCodegen({ projectRoot: projectDir, check: true });
			return undefined;
		} catch (error) {
			if (!(error instanceof CodegenError)) throw error;
			if (error.code !== "HOBO_CODEGEN_BUSY" || Date.now() >= deadline)
				return error;
		}
		await setTimeout(100);
	}
}

export function createDevCommand(
	deps: DevCommandDeps = {},
): CommandModule<"dev"> {
	const command: CommandModule<"dev"> = {
		implemented: Boolean(
			deps.serveProject ?? deps.runtime ?? deps.resolveRuntime,
		),
		run: async ({ context, flags, emitProgress }) => {
			const projectDir = context.projectDir ?? context.cwd;
			const forceServe = flags.serve === true;
			const once =
				flags.once === true ||
				flags.json === true ||
				(!forceServe && (!process.stdin.isTTY || !process.stdout.isTTY));
			if (
				once &&
				flags.once !== true &&
				flags.json !== true &&
				!forceServe &&
				(!process.stdin.isTTY || !process.stdout.isTTY)
			) {
				emitProgress(
					"hobo dev: non-interactive terminal detected — running one-shot probe and exiting. Run `hobo dev` in an interactive terminal, or pass `--serve`, for the long-lived dev server.",
				);
			}
			const portReading = readInput(
				flags.port ?? undefined,
				checkPortNumber,
				"number",
			);
			if (portReading.kind === "invalid")
				return {
					ok: false,
					status: "refused",
					code: "HOBO_CLI_USAGE",
					message: "--port takes a whole number from 0 to 65535.",
				};
			const port =
				portReading.kind === "present" ? portReading.value : undefined;

			const stale = await generatedRuntimeError(
				projectDir,
				emitProgress,
				deps.isWritable ?? hasWriteAccess,
			);
			if (stale)
				return {
					...codegenFailure("codegen", stale),
					data: { command: "dev", detail: stale.detail },
				};

			if (deps.serveProject) {
				const startedAt = Date.now();
				try {
					const serve = await deps.serveProject({
						projectDir,
						...(port !== undefined ? { port } : undefined),
						once,
						emitProgress,
					});
					const bootMs = Date.now() - startedAt;
					const ok = serve.probe.status === 200 && bootMs <= DEV_COLD_BUDGET_MS;
					if (!once) {
						emitProgress(
							`hobo dev: listening on ${serve.primaryUrl} (Ctrl-C to stop)`,
						);
						await serve.waitUntilStopped();
					} else {
						await serve.close();
					}
					return {
						ok,
						status: ok ? "serving" : "degraded",
						code: ok ? "HOBO_OK" : "HOBO_DEV_DEGRADED",
						message: ok
							? `hobo dev serving ${serve.primaryUrl} on Yard '${serve.yardName}' Camp ${serve.campId} componentHost=${serve.componentHost ?? "local"} (bindle ${serve.bindleName}, booted in ${bootMs}ms)`
							: `hobo dev booted but did not serve cleanly (status ${serve.probe.status}, ${bootMs}ms)`,
						data: {
							command: "dev",
							mode: "local-yard",
							componentHost: serve.componentHost ?? "local",
							deploymentId: deploymentIdFor(projectDir),
							localUrl: serve.primaryUrl,
							runtime: serve.componentHost ?? "local",
							yard: serve.yardName,
							campId: serve.campId,
							providerId: serve.providerId,
							bindleName: serve.bindleName,
							endpoints: serve.endpoints,
							...(serve.exposedEndpoints !== undefined
								? { exposedEndpoints: serve.exposedEndpoints }
								: undefined),
							serviceDiscovery: serve.serviceDiscovery,
							...(serve.bindleEnv !== undefined
								? { bindleEnv: serve.bindleEnv }
								: undefined),
							...(serve.namedEndpoints !== undefined
								? { namedEndpoints: serve.namedEndpoints }
								: undefined),
							...(serve.primaryNamedUrl !== undefined
								? {
										primaryNamedUrl: serve.primaryNamedUrl,
										localNamedUrl: serve.primaryNamedUrl,
									}
								: undefined),
							offline: true,
							bootMs,
							withinColdBudget: bootMs <= DEV_COLD_BUDGET_MS,
							coldBudgetMs: DEV_COLD_BUDGET_MS,
							served: serve.probe,
							once,
						},
					};
				} catch (error) {
					if (!(error instanceof NoBindleError)) throw error;
					emitProgress(
						"hobo dev: no loadable project Bindle; running the runtime-local probe",
					);
				}
			}

			const runtime =
				deps.runtime ?? (await deps.resolveRuntime?.(projectDir)) ?? null;
			if (!runtime) {
				return stubResult("dev");
			}

			const bindle = await loadProjectManifest(projectDir);
			if (!bindle) {
				return stubResult("dev");
			}

			const deploymentId = deploymentIdFor(projectDir);
			const boot = await bootLocalCamp(runtime, { deploymentId, emitProgress });
			const ok = boot.served.status === 200 && boot.withinColdBudget;

			return {
				ok,
				status: ok ? "serving" : "degraded",
				code: ok ? "HOBO_OK" : "HOBO_DEV_DEGRADED",
				message: ok
					? `hobo dev serving ${boot.localUrl} on ${boot.runtime} (offline, booted in ${boot.bootMs}ms)`
					: `hobo dev booted but did not serve cleanly (status ${boot.served.status}, ${boot.bootMs}ms)`,
				data: {
					command: "dev",
					mode: "runtime-local-probe",
					deploymentId,
					localUrl: boot.localUrl,
					runtime: boot.runtime,
					offline: boot.offline,
					bootMs: boot.bootMs,
					withinColdBudget: boot.withinColdBudget,
					coldBudgetMs: DEV_COLD_BUDGET_MS,
					served: boot.served,
					linkedComponents: boot.linkedComponents,
					events: boot.events.map((event) => event.type),
					streamedFrames: boot.streamedFrames,
				},
			};
		},
	};
	return withExecution("dev", command, ({ data }) =>
		componentHostExecution(String(data?.componentHost ?? "local")),
	);
}
