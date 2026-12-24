import "@hobo/data-node-sqlite/install";
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { create } from "@bufbuild/protobuf";
import { ConfigurationSchema, parseConfiguration } from "@hobo/ci-core";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import { relayInstallAssets } from "./assets.js";
import { createControlAuthenticator } from "./control-auth.js";
import { createGithubAppTransport, type GithubAppTransport } from "./github.js";
import { createGithubOidcVerifier } from "./oidc.js";
import { acquirePartitionLock } from "./partition-lock.js";
import { githubCiProviders } from "./provider-contracts.js";
import { createRelayHost, type RelayAgent } from "./relay-host.js";
import {
	createRelayWiring,
	type RelayWiring,
	relayWiringFlags,
	relayWiringOn,
} from "./relay-wiring.js";

function required(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name];
	if (!value) throw new Error(`missing configuration: ${name}`);
	return value;
}

const RELAY_SECRETS_REQUIRED =
	"the relay takes its GitHub App key and webhook secret only from a host that opened the owner's secret store: run it with hobo ci serve";

/** Relay secrets a host hands over in memory (see `startRelayFromEnvironment`). */
export interface RelaySecrets {
	readonly githubAppPrivateKey: string;
	readonly webhookSecret: string;
	readonly ingressForwardSecret?: string;
}

/**
 * Start the relay's Node host from `HOBO_CI_*` configuration: one SQLite
 * partition, fenced by its lock file. No process-global signal handler is
 * registered here.
 */
export async function startRelayFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	/** A host embedding the relay may supply its own GitHub App transport. */
	ports: {
		github?: GithubAppTransport;
		enqueueReviewedWorkflow?: Parameters<
			typeof createRelayHost
		>[0]["enqueueReviewedWorkflow"];
		secrets?: RelaySecrets;
		/**
		 * Builds the optional CI agent once the store is open. It is handed the
		 * repositories this relay is connected to, read fresh on every call.
		 */
		agent?: (relay: {
			connections(): Promise<
				readonly { installationId: number; repository: string }[]
			>;
		}) => RelayAgent | Promise<RelayAgent>;
	} = {},
) {
	const publicUrl = new URL(required(env, "HOBO_CI_PUBLIC_URL"));
	const requestedHost = env.HOBO_CI_HOST ?? "127.0.0.1";
	// HTTP is only useful for a local, explicitly opted-in relay. In particular,
	// an HTTP public URL must not be paired with a wildcard listener, where
	// account bearer tokens and webhook payloads could escape the host.
	const localHttp =
		env.HOBO_CI_ALLOW_INSECURE_LOOPBACK === "1" &&
		publicUrl.protocol === "http:" &&
		["127.0.0.1", "localhost"].includes(publicUrl.hostname) &&
		["127.0.0.1", "localhost"].includes(requestedHost);
	if (
		(publicUrl.protocol !== "https:" && !localHttp) ||
		publicUrl.username ||
		publicUrl.password ||
		publicUrl.pathname !== "/" ||
		publicUrl.search ||
		publicUrl.hash
	)
		throw new Error(
			"relay public URL must be an HTTPS origin or explicitly enabled loopback HTTP origin with a loopback listener",
		);
	// Do not rely on DNS/hosts resolution of `localhost` for an insecure bind.
	const host = localHttp ? "127.0.0.1" : requestedHost;
	const port = Number(env.HOBO_CI_PORT ?? "8787");
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error("invalid relay port");
	const secrets = ports.secrets;
	if (secrets === undefined) throw new Error(RELAY_SECRETS_REQUIRED);
	const privateKey = secrets.githubAppPrivateKey;
	if (createPrivateKey(privateKey).asymmetricKeyType !== "rsa")
		throw new Error("GitHub App key must be RSA");
	const authenticate = createControlAuthenticator(
		readFileSync(required(env, "HOBO_CI_CONTROL_TOKENS_FILE"), "utf8"),
	);
	for (const name of [
		"HOBO_CI_WEBHOOK_SECRET",
		"HOBO_CI_INGRESS_FORWARD_SECRET",
	]) {
		if (env[name] !== undefined)
			throw new Error(
				`${name} is not read from the environment: ${RELAY_SECRETS_REQUIRED}`,
			);
	}
	const { webhookSecret, ingressForwardSecret } = secrets;
	if (
		Buffer.byteLength(webhookSecret, "utf8") < 32 ||
		(ingressForwardSecret !== undefined &&
			Buffer.byteLength(ingressForwardSecret, "utf8") < 32)
	)
		throw new Error("relay secrets must contain at least 32 bytes");
	const assets = relayInstallAssets();
	const database = required(env, "HOBO_CI_DB");
	const lock = await acquirePartitionLock(database);
	let store: SqliteCiStore;
	let wiring: RelayWiring | undefined;
	try {
		store = new SqliteCiStore(database, {
			providers: githubCiProviders,
			onLeaseReserved: (reserved) => void wiring?.recordLease(reserved),
		});
	} catch (error) {
		await lock.release();
		throw error;
	}
	try {
		if (!(await store.configuration()))
			await store.configure(
				env.HOBO_CI_CONFIG
					? parseConfiguration(
							readFileSync(env.HOBO_CI_CONFIG, "utf8"),
							githubCiProviders,
						)
					: create(ConfigurationSchema),
				0,
				new Date().toISOString(),
			);
		const agent = await ports.agent?.({
			connections: async () =>
				((await store.configuration())?.configuration?.connections ?? []).map(
					(connection) => ({
						installationId: connection.installationId,
						repository: connection.repository,
					}),
				),
		});
		const relayLog = (
			event: string,
			fields: Readonly<Record<string, string | number | boolean>>,
		) =>
			process.stdout.write(
				`${JSON.stringify({ level: "info", event, ...fields })}\n`,
			);
		const github =
			ports.github ??
			createGithubAppTransport({
				appId: required(env, "HOBO_CI_GITHUB_APP_ID"),
				privateKey,
			});
		const flags = relayWiringFlags(env);
		const wired = relayWiringOn(flags)
			? createRelayWiring({
					flags,
					github,
					connections: async () =>
						(
							(await store.configuration())?.configuration?.connections ?? []
						).map((connection) => ({
							accountId: connection.accountId,
							installationId: connection.installationId,
							repository: connection.repository,
							public: connection.publicRepositoryAcknowledged,
						})),
					database:
						env.HOBO_CI_WIRING_DB ??
						join(dirname(database), "relay-wiring.sqlite"),
					node: `relay-${hostname()}`,
					authenticate,
					log: relayLog,
				})
			: undefined;
		wiring = wired;
		const { service, runtime } = createRelayHost({
			enqueueReviewedWorkflow: ports.enqueueReviewedWorkflow,
			store,
			agent,
			wiring: wired && {
				onWebhook: (webhook) => void wired.onWebhook(webhook),
				control: (request) => wired.control(request),
			},
			github,
			identity: createGithubOidcVerifier(publicUrl.origin),
			webhookSecret,
			ingressForwardSecret,
			authenticate,
			publicOrigin: publicUrl.origin,
			allowLoopbackHttp: localHttp,
			assets,
			host,
			port,
			stubEngines: Object.fromEntries(
				(env.HOBO_CI_STUB_ENGINES ?? "")
					.split(",")
					.map((value) => value.trim())
					.filter(Boolean)
					.map((id) => [id, { ready: () => true }]),
			),
			trustProxy: env.HOBO_CI_TRUST_PROXY === "1",
			logger: (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`),
		});
		await service.start();
		let stopping: Promise<{ drained: boolean }> | undefined;
		return {
			service,
			runtime,
			store,
			wiring: wired,
			stop() {
				stopping ??= (async () => {
					const result = await service.stop();
					wired?.close();
					if (result.drained) await lock.release();
					return result;
				})();
				return stopping;
			},
		};
	} catch (error) {
		wiring?.close();
		store.close();
		await lock.release();
		throw error;
	}
}
const entry = process.argv[1];
// Not inside a bundled controller release, whose entry is another module.
if (
	process.env.HOBO_CI_RELEASE_BUILD !== "1" &&
	entry &&
	import.meta.url === pathToFileURL(entry).href
) {
	startRelayFromEnvironment()
		.then((running) => {
			const stop = () => {
				void running
					.stop()
					.then((result) => {
						if (!result.drained) process.exit(1);
					})
					.catch(() => process.exit(1));
			};
			process.once("SIGTERM", stop);
			process.once("SIGINT", stop);
		})
		.catch(() => {
			process.stderr.write(
				"HoBo CI service could not start; check secret bindings, database ownership and configuration.\n",
			);
			process.exitCode = 1;
		});
}
