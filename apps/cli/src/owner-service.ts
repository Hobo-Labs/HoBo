import { readFileSync, realpathSync } from "node:fs";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { applyEgressToProcess } from "@hobo/ci-cli";
import { parseBitwardenBinding } from "@hobo/relay/preflight";
import { z } from "zod";
import { createBitwardenRelayHost } from "./bitwarden-host.js";
import { bitwardenProductionOrigin } from "./ci-relay-preflight.js";
import type { ProviderHost } from "./mcp-provider-host.js";
import { composeHoboMcp } from "./mcp-serve.js";
import {
	createMcpStdioSession,
	localOperatorAuth,
	serveMcpStdio,
} from "./mcp-stdio.js";
import { ownerAdmission } from "./owner-admission.js";
import {
	OwnerDeviceFailure,
	ownerFailure,
	readOwnerSession,
} from "./owner-device-failure.js";
import type { HostedPairing } from "./owner-device-operations.js";
import { readOwnerLocator } from "./owner-device-store.js";
import { ownerGrant } from "./owner-grant.js";
import type { RecoveryProviders } from "./owner-receipt-fallback.js";
import { ownerTransport } from "./owner-transport.js";

export async function startOwnerService(
	projectDir: string,
	bindingFile: string,
	runtime = "/run/hobo-owner",
	state = "/var/lib/hobo-owner-grants",
	providerHost?: ProviderHost,
	recoveryProviders?: RecoveryProviders,
) {
	const binding = parseBitwardenBinding(readFileSync(bindingFile, "utf8"));
	if (
		binding?.environment !== "production" ||
		realpathSync(projectDir) !== projectDir ||
		(providerHost && providerHost.projectDir !== projectDir) ||
		(recoveryProviders &&
			(recoveryProviders.projectDir !== projectDir ||
				!z.function().safeParse(recoveryProviders.discover).success ||
				!z.function().safeParse(recoveryProviders.isIsolated).success))
	)
		throw Error("Invalid host configuration");
	const productionOrigin = await bitwardenProductionOrigin(projectDir, binding);
	const grant = ownerGrant(state, projectDir, binding);
	const projection = createBitwardenRelayHost(binding, undefined, grant.save);
	let connection: Writable | undefined;
	const output = new Writable({
		write(data, _enc, done) {
			connection?.write(data);
			done();
		},
	});
	const owner = composeHoboMcp({
		projectDir,
		output,
		remote: true,
		bitwardenRelay: productionOrigin
			? { ...projection, productionOrigin }
			: projection,
	});
	const lifetime = new AbortController();
	const recover = async (signal = lifetime.signal) => {
		const configured = await readOwnerSession(
			() => readOwnerLocator(projectDir),
			signal,
		);
		if (
			configured.HOBO_SECRET_STORE &&
			configured.HOBO_SECRET_STORE !== "bitwarden"
		)
			return;
		if (
			!(await owner.resumePairedStore(signal)) &&
			configured.HOBO_SECRET_STORE === "bitwarden"
		)
			await owner.sessions.establish(projectDir, "ci");
		const active = owner.sessions.status(projectDir, "ci");
		if (!active.established || active.store !== "Bitwarden") return;
		if (!owner.bitwardenProfile) return;
		const id = grant.read(await owner.bitwardenProfile());
		const pin = owner.sessions.entries(projectDir, "ci").pinBitwardenDeployment;
		if (!id || !pin) return;
		try {
			for (const phase of ["stage", "authorize", "complete"] as const)
				await pin(binding, id, phase);
		} catch {
			await pin(binding, id, "revoke");
		}
	};
	try {
		await recover().catch(() => undefined);
		const { session } = owner;
		const admit = ownerAdmission();
		const reset = () => {
			delete session.providerHost;
			delete session.notify;
			delete session.request;
			delete session.privateRequest;
			const clean = createMcpStdioSession(session.capture, session.storeChoice);
			session.support = clean.support;
			session.storeSupport = clean.storeSupport;
		};
		let pairing:
			| ReturnType<
					typeof import("./owner-device-operations.js").runHostedOwnerDevice
			  >
			| undefined;
		const stop = await ownerTransport({
			directory: runtime,
			origin: binding.endpoint,
			read: projection.handle,
			control: async (input, target) => {
				if (!admit("control")) return;
				try {
					connection = target;
					reset();
					if (providerHost) session.providerHost = providerHost;
					if (!owner.sessions.status(projectDir, "ci").established)
						await recover().catch(() => undefined);
					await serveMcpStdio({
						server: owner.server,
						session,
						cancelOnDisconnect: providerHost !== undefined,
						auth: localOperatorAuth(),
						input,
						output: target,
					});
				} finally {
					connection = undefined;
					admit("settle");
					reset();
				}
			},
		});
		const startPairing = async (
			options: HostedPairing,
			mode: "reuse" | "enroll" | "independent",
		) => {
			if (!admit(mode === "independent" ? "reuse" : mode))
				throw new OwnerDeviceFailure("HOBO_OWNER_HOST_UNAVAILABLE");
			try {
				if (!productionOrigin)
					throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
				const signal = options.signal
					? AbortSignal.any([lifetime.signal, options.signal])
					: lifetime.signal;
				reset();
				const task = import("./owner-device-operations.js").then(
					async ({
						runHostedOwnerDevice,
						runIndependentOwnerDevice,
						runOwnerDevice,
					}) => {
						if (mode === "independent") {
							if (!recoveryProviders || options.bitwardenKey)
								throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
							return runIndependentOwnerDevice(
								owner,
								projectDir,
								{ ...options, signal },
								{ providers: recoveryProviders, binding },
								state,
							);
						}
						if (
							!signal.aborted &&
							!owner.sessions.status(projectDir, "ci").established
						) {
							try {
								await recover(signal);
							} catch (error) {
								const failure = ownerFailure(
									error instanceof Error ? error : undefined,
									"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
								);
								if (
									mode !== "reuse" ||
									options.bitwardenKey ||
									!recoveryProviders ||
									failure.code !== "HOBO_OWNER_STORE_RECEIPT_MISSING"
								)
									throw failure;
								return runOwnerDevice({
									...options,
									signal,
									cwd: projectDir,
									storePolicy: "reuse-only",
									recoveryReader: { providers: recoveryProviders, binding },
								});
							}
						}
						return runHostedOwnerDevice(
							owner,
							projectDir,
							{
								...options,
								signal,
							},
							mode === "enroll",
						);
					},
				);
				pairing = task;
				return await task;
			} finally {
				pairing = undefined;
				admit("settle");
				reset();
			}
		};
		const close = async () => {
			await pairing?.catch(() => undefined);
			projection.close();
			await stop();
			await owner.close();
			output.end();
		};
		let closing: Promise<void> | undefined;
		const shutdown = () => {
			if (!closing) {
				admit("shutdown");
				closing = Promise.resolve().then(close);
				lifetime.abort();
			}
			return closing;
		};
		return Object.assign(shutdown, {
			pair: (options: HostedPairing) => startPairing(options, "reuse"),
			pairIndependent: (options: Omit<HostedPairing, "bitwardenKey">) =>
				startPairing(options, "independent"),
			connectAndPair: (options: HostedPairing) =>
				startPairing(options, "enroll"),
		});
	} catch (error) {
		await owner.close();
		throw error;
	}
}
async function main() {
	process.umask(0o077);
	applyEgressToProcess(process.env);
	const [project, file] = process.argv.slice(2);
	if (!project || !file || process.argv.length !== 4)
		throw Error("Invalid service arguments");
	const stop = await startOwnerService(project, file);
	const shutdown = () => {
		void stop().catch(() => {
			process.exitCode = 1;
		});
	};
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	void main().catch(() => {
		process.exitCode = 1;
	});
