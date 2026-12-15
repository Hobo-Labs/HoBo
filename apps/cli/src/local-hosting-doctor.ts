import { ensureKubectlBinary } from "@hobo-labs/platform-sdk/runtimes/oci";
import { ensureIsolatedWasmToolchain } from "@hobo-labs/platform-sdk/runtimes/wasm";
import {
	type ComponentHostKind,
	DEFAULT_COMPONENT_HOST,
	yardConfigPath,
} from "./bare-metal-yard.js";
import { describeBrokerRuntime } from "./broker-runtime.js";
import { installedHostKinds } from "./installed-runtimes.js";
import { hostToRuntimeInstallId } from "./runtime-catalog.js";

async function inspectHostTools(
	kind: ComponentHostKind,
	hoboHome: string,
	env: NodeJS.ProcessEnv,
) {
	const options = { hoboHome, env, download: false };
	try {
		if (kind === "wasm") {
			const { wasmtime, jco } = await ensureIsolatedWasmToolchain(options);
			return {
				kind,
				toolsReady: true,
				wasmtime: wasmtime.version,
				jco: jco.version,
			};
		}
		if (kind === "oci") {
			const kubectl = await ensureKubectlBinary(options);
			return { kind, toolsReady: true, kubectl: kubectl.version };
		}
		return { kind, toolsReady: true };
	} catch {
		return { kind, toolsReady: false };
	}
}

export async function buildLocalHostingDoctorSection(
	hoboHome: string,
	env: NodeJS.ProcessEnv,
) {
	let state: ReturnType<typeof describeBrokerRuntime>;
	let installed: readonly ComponentHostKind[];
	try {
		state = describeBrokerRuntime(hoboHome);
		installed = installedHostKinds(hoboHome);
	} catch {
		return {
			report: {
				status: "invalid_config",
				configPath: yardConfigPath(hoboHome),
			},
			summary: "Local hosting configuration is unreadable or invalid.",
			remediation: [
				`Check yard.json, broker-runtime.json and installed-runtimes.json under ${hoboHome} before running \`hobo up\`.`,
			],
		};
	}
	const hosts = await Promise.all(
		installed.map((kind) => inspectHostTools(kind, hoboHome, env)),
	);
	const componentHost = state.yard?.componentHost ?? DEFAULT_COMPONENT_HOST;
	const remediation: string[] = [];
	const selected = hosts.find((host) => host.kind === componentHost);
	if (!selected) {
		remediation.push(
			`Run \`hobo add ${hostToRuntimeInstallId(componentHost)}\` to install the configured runtime.`,
		);
	}
	for (const host of hosts) {
		if (host.toolsReady) continue;
		const variable =
			host.kind === "wasm" ? "HOBO_WASMTIME_BIN" : "HOBO_KUBECTL_BIN";
		remediation.push(
			`Run \`hobo up\` to prepare ${host.kind} tools or set ${variable} to the installed executable.`,
		);
	}
	const status = !selected?.toolsReady
		? "host_not_ready"
		: !state.yard || !state.broker
			? "automatic"
			: "ready";
	const summary =
		status === "automatic"
			? "Local hosting will be configured automatically by `hobo up`."
			: status === "ready"
				? `Local hosting is configured (component host ${componentHost}).`
				: `Local component host ${componentHost} needs attention.`;
	return {
		report: {
			status,
			configPath: state.yardConfigPath,
			config: state.yard,
			broker: state.broker,
			componentHost,
			hosts,
		},
		summary,
		remediation,
	};
}
