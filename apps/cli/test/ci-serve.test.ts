import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { create, toJsonString } from "@bufbuild/protobuf";
import type { QueueProfile } from "@hobo/ci-agent/ai-sdk";
import { type OpenedSecretStore, secretStoreLocatorPath } from "@hobo/ci-cli";
import {
	ConfigurationSchema,
	ConfigurationStateSchema,
	ConnectionSchema,
	DesiredCiPolicySchema,
	defineCiPolicy,
} from "@hobo/ci-core";
import {
	createAdmissionOrder,
	createGithubAppManifest,
	createRelayWiring,
	RELAY_WIRING_OFF,
	type RelayWiring,
} from "@hobo/ci-gh-actions";
import { startRelayFromEnvironment } from "@hobo/ci-gh-actions/cli-serve";
import { githubCiProviders } from "@hobo/ci-gh-actions/provider-contracts";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	ciServeConfiguration,
	ciWorkerEnvironment,
	codexAgentHost,
	resolveCiServePlan,
	runCiServe,
	startCiServe,
	startPullAdmission,
} from "../src/ci-serve.js";

const ListenAddress = z.object({
	address: z.string(),
	family: z.string(),
	port: z.number().int().positive(),
});

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

const policyJson = () =>
	JSON.parse(
		toJsonString(
			DesiredCiPolicySchema,
			defineCiPolicy(
				{
					accountId: "local-dev",
					tenantId: "local-dev",
					pool: { label: "hobo", os: "linux", architecture: "x64" },
					providers: [
						{
							id: "gh",
							kind: "github",
							connectionRef: "gh",
							runsOn: "ubuntu-24.04",
						},
					],
					budget: {
						scope: "ci-account",
						currency: "USD",
						period: "manual",
						timeZone: "UTC",
						limitMicros: 1,
					},
					routing: {
						strategy: "min-cost",
						noEligibleProvider: "queue",
						unknownAllocation: "zero",
					},
					thresholds: [],
				},
				githubCiProviders,
			),
		),
	);

const minimalProject = {
	defaultEnvironment: "local",
	environments: {
		local: {
			relayOrigin: "http://127.0.0.1:8787",
			allowInsecureLoopback: true,
			jobAdmission: "pull",
			engines: ["gh-actions", "vercel"],
			policy: policyJson(),
		},
	},
};

async function projectRoot(projectJson = JSON.stringify(minimalProject)) {
	const root = await mkdtemp(join(tmpdir(), "hobo-ci-serve-"));
	directories.push(root);
	await mkdir(join(root, ".hobo"), { recursive: true });
	await mkdir(join(root, "apps", "relay"), {
		recursive: true,
	});
	await mkdir(
		join(root, "packages", "internal", "providers", "ci", "gh-actions"),
		{
			recursive: true,
		},
	);
	await writeFile(join(root, ".hobo", "ci.json"), projectJson);
	return root;
}

/** Store entries stay string-valued; the parser decides which shapes are legal. */
function withStore(store: Readonly<Record<string, string>>): string {
	return JSON.stringify({
		...minimalProject,
		environments: {
			local: { ...minimalProject.environments.local, store },
		},
	});
}

const git = async () => "git@github.com:example/project.git";

/** The owner's store, holding what a test puts in it (memory only). */
function memoryStore(entries: Readonly<Record<string, string>>) {
	const port = createMemorySecretsPort({ id: "memory" });
	const store: OpenedSecretStore = {
		id: "infisical",
		port,
		reference: (name) => `infisical://proj/prod/hobo-ci/${name}`,
	};
	return async () => {
		for (const [name, value] of Object.entries(entries))
			await port.put(name, value);
		return store;
	};
}

const githubRelay = "https://ci.hobo.example";
const githubOwnerEnv = {
	HOBO_CI_GITHUB_OWNER_ID: "42",
	HOBO_CI_GITHUB_OWNER_TYPE: "User",
};
const githubSettings = JSON.stringify({
	HOBO_CI_PUBLIC_URL: githubRelay,
	HOBO_CI_GITHUB_OWNER: "octo",
});
function fakeAppFetch(ownerId = 42): typeof fetch {
	const manifest = createGithubAppManifest({
		name: "HoBo CI",
		relayUrl: githubRelay,
		manifestCallbackUrl: `${githubRelay}/ci/app-bootstrap/callback`,
		installationCallbackUrl: `${githubRelay}/ci/app-registration/install-callback`,
	});
	return async (input) => {
		const path = new URL(String(input)).pathname;
		if (path === "/app")
			return Response.json({
				id: 4242,
				slug: "hobo-ci",
				owner: { id: ownerId, type: "User" },
				external_url: githubRelay,
				permissions: manifest.defaultPermissions,
				events: manifest.defaultEvents,
			});
		if (path === "/users/octo")
			return Response.json({ id: ownerId, type: "User", login: "octo" });
		if (path === "/app/hook/config")
			return Response.json({
				url: `${githubRelay}/ci/github/webhooks`,
				content_type: "json",
				insecure_ssl: "0",
			});
		return new Response(null, { status: 404 });
	};
}

function storedApp(privateKey: string, webhookSecret: string) {
	return {
		HOBO_CI_SETTINGS: githubSettings,
		HOBO_CI_GITHUB_APP_PRIVATE_KEY: privateKey,
		HOBO_CI_WEBHOOK_SECRET: webhookSecret,
		HOBO_CI_GITHUB_APP_CLIENT_SECRET: "client-secret",
		HOBO_CI_GITHUB_APP_CLIENT_ID: "Iv1.client",
		HOBO_CI_GITHUB_APP_ID: "4242",
	};
}

/** No store opens (the default opener would read the committed locator). */
const noStore = async () => undefined;

async function testPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const port = ListenAddress.parse(server.address()).port;
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
		server.on("error", reject);
	});
}

describe("hobo ci serve multi-engine", () => {
	it.each([
		["HOBO_CI_GITHUB_APP_KEY_FILE", "HOBO_CI_GITHUB_APP_PRIVATE_KEY"],
		["HOBO_CI_GITHUB_APP_PRIVATE_KEY_FILE", "HOBO_CI_GITHUB_APP_PRIVATE_KEY"],
		["HOBO_CI_GITHUB_APP_ID_FILE", "HOBO_CI_GITHUB_APP_ID"],
		["HOBO_CI_WEBHOOK_SECRET_FILE", "HOBO_CI_WEBHOOK_SECRET"],
		["HOBO_CI_ACCOUNT_TOKEN_FILE", "HOBO_CI_ACCOUNT_TOKEN"],
		["HOBO_CI_INGRESS_FORWARD_SECRET_FILE", "HOBO_CI_INGRESS_FORWARD_SECRET"],
	])(
		"refuses %s and points the operator to the owner's store entry",
		async (variable, entry) => {
			const cwd = await projectRoot();
			const home = await mkdtemp(join(tmpdir(), "hobo-ci-retired-file-"));
			directories.push(home);
			const path = join(home, "fixture-credential-path");
			let opened = false;
			const started = startCiServe({
				cwd,
				options: {
					environment: "local",
					port: "31234",
					home,
					installationId: "1",
				},
				env: { [variable]: path },
				git,
				openStore: async () => {
					opened = true;
					return undefined;
				},
			});
			await expect(started).rejects.toThrow(
				`${variable} is set in the environment and not read: hobo ci serve reads its credentials only from your secret store. Unset it and keep ${entry} in your secret store; hobo ci up connects GitHub there.`,
			);
			await expect(started).rejects.not.toThrow(path);
			expect(opened).toBe(false);
		},
	);

	it("refuses an App id in the environment: the owner's store names the App", async () => {
		const cwd = await projectRoot();
		await expect(
			startCiServe({
				cwd,
				options: { environment: "local", port: "31234" },
				env: { HOBO_CI_GITHUB_APP_ID: "123" },
				git,
				openStore: noStore,
			}),
		).rejects.toThrow(
			"HOBO_CI_GITHUB_APP_ID is set in the environment and not read. Keep it in your secret store; hobo ci up connects GitHub there.",
		);
	});

	it("never reads a secret value from the environment, and names it without its value", async () => {
		const cwd = await projectRoot();
		const value = "inline-secret-value-0123456789abcdef";
		const started = startCiServe({
			cwd,
			options: { environment: "local", port: "31235" },
			env: {
				HOBO_CI_GITHUB_APP_PRIVATE_KEY: value,
				HOBO_CI_ACCOUNT_TOKEN: value,
			},
			git,
			openStore: noStore,
		});
		await expect(started).rejects.toThrow(
			/HOBO_CI_GITHUB_APP_PRIVATE_KEY, HOBO_CI_ACCOUNT_TOKEN are set in the environment and not read/,
		);
		await expect(started).rejects.not.toThrow(value);
	});

	it("refuses a failed store opening without exposing its diagnostic", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-store-refusal-"));
		directories.push(home);
		const diagnostic = "fixture-sensitive-store-diagnostic";
		let handle: Awaited<ReturnType<typeof startCiServe>> | undefined;
		let failure: unknown;
		try {
			handle = await startCiServe({
				cwd,
				options: {
					environment: "local",
					admission: "push",
					port: String(await testPort()),
					home,
				},
				env: {},
				git,
				openStore: async () => {
					throw new Error(diagnostic);
				},
			});
		} catch (error) {
			failure = error;
		} finally {
			await handle?.stop();
		}
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).toContain("Cannot open the owner's secret store");
		expect(String(failure)).not.toContain(diagnostic);
	});

	it("stops the relay when reporting readiness throws", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-ready-refusal-"));
		directories.push(home);
		let running:
			| Awaited<ReturnType<typeof startRelayFromEnvironment>>
			| undefined;
		let stopped = false;
		try {
			await expect(
				startCiServe({
					cwd,
					options: {
						environment: "local",
						admission: "push",
						port: String(await testPort()),
						home,
					},
					env: {},
					git,
					openStore: noStore,
					startRelay: async (env, ports) => {
						const relay = await startRelayFromEnvironment(env, ports);
						running = relay;
						return {
							...relay,
							async stop() {
								stopped = true;
								await relay.stop();
							},
						};
					},
					emitProgress: (message) => {
						if (message.includes('"event":"serve.ready"'))
							throw new Error("progress failed");
					},
				}),
			).rejects.toThrow("progress failed");
			expect(running).toBeDefined();
			expect(stopped).toBe(true);
		} finally {
			if (!stopped) await running?.stop();
		}
	});

	it("stops the relay when the command cannot report its listening address", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-listening-refusal-"));
		directories.push(home);
		let running:
			| Awaited<ReturnType<typeof startRelayFromEnvironment>>
			| undefined;
		let stopped = false;
		try {
			const result = await runCiServe({
				cwd,
				options: {
					environment: "local",
					admission: "push",
					port: String(await testPort()),
					home,
				},
				env: {},
				git,
				waitUntilSignal: false,
				startRelay: async (env, ports) => {
					const relay = await startRelayFromEnvironment(env, ports);
					running = relay;
					return {
						...relay,
						async stop() {
							stopped = true;
							await relay.stop();
						},
					};
				},
				emitProgress: (message) => {
					if (message.startsWith("HoBo CI relay listening"))
						throw new Error("listening report failed");
				},
			});
			expect(result.message).toContain("listening report failed");
			expect(running).toBeDefined();
			expect(stopped).toBe(true);
		} finally {
			if (!stopped) await running?.stop();
		}
	});

	it("starts nothing for a plan it cannot hold to", async () => {
		const cwd = await projectRoot();
		for (const [reason, options, remotes] of [
			["admission must be push or pull", { admission: "both" }, "origin"],
			["invalid relay origin", { origin: "http://relay.example" }, "origin"],
			[
				"invalid relay origin",
				{ origin: "https://a:b@relay.example" },
				"origin",
			],
			["invalid relay port", { origin: "http://127.0.0.1:0" }, "origin"],
			[
				"does not match environment local",
				{ origin: "https://relay.example" },
				"origin",
			],
			["invalid --port", { port: "0" }, "origin"],
			["invalid --port", { port: "http" }, "origin"],
			["refusing non-loopback bind", { host: "0.0.0.0" }, "origin"],
			["invalid installation id", { installationId: "-1" }, "origin"],
			["missing git remote", { remote: "upstream" }, "origin"],
			["missing git remote", {}, "first\nsecond"],
			["missing git remote", {}, ""],
		] as const) {
			const result = await runCiServe({
				cwd,
				options: { environment: "local", ...options },
				env: {},
				git: async (args) =>
					args.length === 1 ? remotes : "git@github.com:example/project.git",
				startRelay: async () => {
					throw new Error("the relay must not start");
				},
			});
			expect(result, reason).toMatchObject({ ok: false, status: "usage" });
			expect(result.message).toContain(reason);
		}
	});

	it("prints the plan without its secrets, on a free port when the origin names none", async () => {
		const cwd = await projectRoot(
			JSON.stringify({
				...minimalProject,
				environments: {
					local: {
						...minimalProject.environments.local,
						relayOrigin: "http://localhost",
					},
				},
			}),
		);
		const result = await runCiServe({
			cwd,
			options: {
				config: join(cwd, ".hobo", "ci.json"),
				environment: "local",
				repo: "example/chosen",
				printConfig: true,
			},
			env: {},
			git: async () => {
				throw new Error("--repo needs no remote");
			},
		});
		const printed = JSON.parse(result.message ?? "");
		expect(printed.repository).toBe("example/chosen");
		expect(printed.bind.port).toBeGreaterThan(1023);
		expect(new URL(printed.relayOrigin).port).toBe(String(printed.bind.port));
	});

	it("serves until it is told to stop, then stops the relay", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-signal-"));
		directories.push(home);
		let stops = 0;
		const listening = () => [
			...process.listeners("SIGINT"),
			...process.listeners("SIGTERM"),
		];
		const before = new Set(listening());
		const added = () => listening().filter((listener) => !before.has(listener));
		const served = runCiServe({
			cwd,
			options: {
				environment: "local",
				admission: "push",
				port: String(await testPort()),
				home,
			},
			env: {},
			git,
			startRelay: async (env, ports) => {
				const relay = await startRelayFromEnvironment(env, ports);
				return {
					...relay,
					async stop() {
						stops += 1;
						await relay.stop();
					},
				};
			},
		});
		await vi.waitFor(() => expect(added()).toHaveLength(2), {
			timeout: 10_000,
		});
		expect(stops).toBe(0);
		process.emit("SIGTERM");
		expect(await served).toEqual({ message: "HoBo CI relay stopped." });
		expect(stops).toBe(1);
		expect(added()).toEqual([]);
	});

	it("print-config lists resolved engines", async () => {
		const cwd = await projectRoot();
		const plan = await resolveCiServePlan({
			cwd,
			options: { environment: "local", engines: ["gh-actions"] },
			env: {},
			git,
		});
		expect(plan.engines).toEqual(["gh-actions"]);
	});

	it("defaults the worker store to local SQLite, even with DATABASE_URL set", async () => {
		const cwd = await projectRoot();
		const plan = await resolveCiServePlan({
			cwd,
			options: { environment: "local" },
			env: { DATABASE_URL: "postgres://unused.invalid/db" },
			git,
		});
		expect(plan.workerStore).toEqual({ kind: "sqlite" });
		const env = ciWorkerEnvironment({
			relayEnv: {
				HOBO_CI_DB: "/state/relay.sqlite",
				HOBO_CI_STORE_URL_ENV: "X",
			},
			store: plan.workerStore,
			stateDir: "/state",
		});
		expect(env.HOBO_CI_STORE).toBe("sqlite");
		expect(env.HOBO_CI_WORKER_DB).toBe(join("/state", "worker.sqlite"));
		expect(env.HOBO_CI_DB).toBeUndefined();
		expect(env.HOBO_CI_STORE_URL_ENV).toBeUndefined();
	});

	it("refuses a Postgres worker store in the config: the worker's journal is SQLite", async () => {
		const cwd = await projectRoot(
			withStore({ kind: "postgres", urlEnv: "HOBO_CI_SHARED_DB" }),
		);
		await expect(
			resolveCiServePlan({
				cwd,
				options: { environment: "local" },
				env: {},
				git,
			}),
		).rejects.toThrow();
	});

	it("refuses a connection string written into the config", async () => {
		const cwd = await projectRoot(
			withStore({ kind: "postgres", url: "postgres://user:pw@db.invalid/db" }),
		);
		await expect(
			resolveCiServePlan({
				cwd,
				options: { environment: "local" },
				env: {},
				git,
			}),
		).rejects.toThrow();
	});

	it("readyz reports per-engine readiness on mounted paths", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-serve-home-"));
		directories.push(home);
		const key = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		}).privateKey;
		const secret = "test-webhook-secret-for-stored-app";
		const app = storedApp(key, secret);
		const port = String(
			await new Promise<number>((resolve, reject) => {
				import("node:net").then(({ createServer }) => {
					const server = createServer();
					server.listen(0, "127.0.0.1", () => {
						const picked = ListenAddress.parse(server.address()).port;
						server.close((error) => (error ? reject(error) : resolve(picked)));
					});
				});
			}),
		);
		const serveInput = {
			cwd,
			options: {
				environment: "local",
				port,
				home,
				engines: ["gh-actions", "vercel"],
				installationId: "1",
			},
			git,
		};
		await expect(
			startCiServe({
				...serveInput,
				env: githubOwnerEnv,
				fetch: fakeAppFetch(),
				openStore: memoryStore(app),
			}),
		).rejects.toThrow("real App credentials require a CI account token");
		const accountToken = "test-account-token-0123456789abcdef";
		const handle = await startCiServe({
			...serveInput,
			env: githubOwnerEnv,
			fetch: fakeAppFetch(),
			openStore: memoryStore({ ...app, HOBO_CI_ACCOUNT_TOKEN: accountToken }),
		});
		try {
			const control = await readFile(
				join(home, "ci", "serve", "control-tokens.json"),
				"utf8",
			);
			expect(control).not.toContain(accountToken);
			expect(JSON.parse(control).tokens[0].installationIds).toEqual([1]);
			const listenPort = handle.plan.port;
			const rootReady = await fetch(
				`http://127.0.0.1:${listenPort}/readyz`,
			).then((r) => r.json());
			expect(rootReady.engines["gh-actions"].ready).toBe(true);
			expect(rootReady.engines.vercel.ready).toBe(true);
			const body = "{}";
			const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
			const webhook = await fetch(
				`http://127.0.0.1:${listenPort}/ci/engines/gh-actions/github/webhooks`,
				{
					method: "POST",
					headers: {
						"x-github-event": "ping",
						"x-hub-signature-256": signature,
					},
					body,
				},
			);
			expect(webhook.status).toBe(202);
			expect(
				(
					await fetch(
						`http://127.0.0.1:${listenPort}/ci/engines/vercel/healthz`,
					)
				).status,
			).toBe(200);
			expect(
				(
					await fetch(
						`http://127.0.0.1:${listenPort}/ci/engines/gh-actions/github/webhooks`,
						{
							method: "POST",
						},
					)
				).status,
			).toBe(401);
		} finally {
			await handle.stop();
		}
	});
});

describe("hobo ci serve with a CI agent", () => {
	const agent = {
		mode: "observe",
		engines: [
			{
				id: "primary",
				kind: "gateway",
				model: "openai/gpt-5.1",
				credential: "owner://TEST_MODEL_KEY",
			},
		],
	};
	const accountToken = "test-account-token-0123456789abcdef";
	const appEntries = storedApp(
		generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		}).privateKey,
		"test-webhook-secret-for-stored-app",
	);
	async function serveInput(project: z.infer<ReturnType<typeof z.json>>) {
		const cwd = await projectRoot(JSON.stringify(project));
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-serve-home-"));
		directories.push(home);
		const { createServer } = await import("node:net");
		const port = await new Promise<number>((resolve, reject) => {
			const server = createServer();
			server.listen(0, "127.0.0.1", () => {
				const picked = ListenAddress.parse(server.address()).port;
				server.close((error) => (error ? reject(error) : resolve(picked)));
			});
		});
		return {
			home,
			agentState: join(home, "ci", "serve", "agent"),
			input: {
				cwd,
				options: {
					environment: "local",
					port: String(port),
					home,
					installationId: "1",
				},
				git,
				fetch: fakeAppFetch(),
			},
		};
	}
	const exists = (path: string) =>
		readFile(path).then(
			() => true,
			() => false,
		);

	it("starts the agent beside the relay when the project has an agent block", async () => {
		const { input, agentState } = await serveInput({
			...minimalProject,
			agent,
		});
		const events: string[] = [];
		const handle = await startCiServe({
			...input,
			env: {},
			openStore: memoryStore({
				...appEntries,
				HOBO_CI_ACCOUNT_TOKEN: accountToken,
				TEST_MODEL_KEY: "not-real",
			}),
			emitProgress: (message) => events.push(message),
		});
		try {
			const ready = await fetch(`http://127.0.0.1:${handle.plan.port}/readyz`);
			expect(ready.status).toBe(200);
			// The agent opened its journal under this serve's state directory.
			expect(await exists(join(agentState, "agent.sqlite"))).toBe(true);
			expect(
				events.some((message) =>
					/"event":"serve\.starting".*"agent":true/.test(message),
				),
			).toBe(true);
		} finally {
			await handle.stop();
		}
	});

	it("requires a trusted host for managed agents and opens no harness until a turn", async () => {
		const config = {
			mode: "observe",
			engines: [{ id: "primary", kind: "harness", model: "codex" }],
		};
		const { input } = await serveInput({ ...minimalProject, agent: config });
		const common = {
			...input,
			env: { HOBO_SESSION_MODE: "required" },
			openStore: memoryStore({
				...appEntries,
				HOBO_CI_ACCOUNT_TOKEN: accountToken,
			}),
		};
		await expect(startCiServe(common)).rejects.toThrow("approved agent host");
		const { parseAgentConfig } = await import("@hobo/ci-agent/config");
		const harnessRunner = vi.fn(async () => {
			throw new Error("no inference on startup");
		});
		const agentHost = vi.fn(async () => ({
			trustedConfig: parseAgentConfig(JSON.stringify(config)),
			authorizeEngine: () => true,
			harnessRunner,
		}));
		const handle = await startCiServe({ ...common, agentHost });
		try {
			expect(agentHost).toHaveBeenCalledWith(
				expect.objectContaining({ environment: "local" }),
			);
			expect(harnessRunner).not.toHaveBeenCalled();
		} finally {
			await handle.stop();
		}
	});

	it.each(["injected", "codex"])(
		"enforces the owner's relay profile for the %s host before opening a runner",
		async (kind) => {
			const primary = {
				id: "primary",
				kind: "harness",
				model: "codex",
			} as const;
			const config = { mode: "observe", engines: [primary] };
			const { input, agentState } = await serveInput({
				...minimalProject,
				agent: config,
			});
			const { parseAgentConfig } = await import("@hobo/ci-agent/config");
			const trustedConfig = parseAgentConfig(JSON.stringify(config));
			const profile: QueueProfile = {
				version: 1,
				role: "queue",
				hosts: ["relay"],
				tools: "none",
				maxMode: "observe",
				publish: false,
				engines: [primary],
				budget: {
					maxInputTokens: 60000,
					maxOutputTokens: 8000,
					maxTokensPerDay: 2000000,
					timeoutSeconds: 120,
					maxResolutionsPerTick: 2,
				},
			};
			const verify = vi.fn(async () => {
				throw new Error("no inference on startup");
			});
			const start = (queueProfile: QueueProfile) =>
				startCiServe({
					...input,
					env: { HOBO_SESSION_MODE: "required" },
					openStore: memoryStore({
						...appEntries,
						HOBO_CI_ACCOUNT_TOKEN: accountToken,
					}),
					agentHost:
						kind === "codex"
							? codexAgentHost({
									trustedConfig,
									queueProfile,
									executable: "unused",
									profile: "unused",
									grant: { identity: "fixture", verify },
								})
							: async () => ({
									trustedConfig,
									queueProfile,
									authorizeEngine: () => true,
									harnessRunner: verify,
								}),
				});
			await expect(start({ ...profile, hosts: ["embedded"] })).rejects.toThrow(
				"approved host",
			);
			await expect(
				start({
					...profile,
					budget: { ...profile.budget, maxOutputTokens: 1 },
				}),
			).rejects.toThrow("queue budget");
			await expect(start(JSON.parse("null"))).rejects.toThrow(
				"version 1 queue profile",
			);
			expect(await exists(join(agentState, "agent.sqlite"))).toBe(false);
			const handle = await start(profile);
			try {
				expect(await exists(join(agentState, "agent.sqlite"))).toBe(true);
				expect(verify).not.toHaveBeenCalled();
			} finally {
				await handle.stop();
			}
		},
	);

	it("releases event subscriptions on failed startup and clean restart", async () => {
		const config = {
			mode: "observe",
			engines: [{ id: "primary", kind: "harness", model: "codex" }],
		};
		const { input } = await serveInput({ ...minimalProject, agent: config });
		const { parseAgentConfig } = await import("@hobo/ci-agent/config");
		const closed = vi.fn();
		const start = (fail: boolean) =>
			startCiServe({
				...input,
				env: { HOBO_SESSION_MODE: "required" },
				openStore: memoryStore({
					...appEntries,
					HOBO_CI_ACCOUNT_TOKEN: accountToken,
				}),
				agentHost: codexAgentHost({
					trustedConfig: parseAgentConfig(JSON.stringify(config)),
					profile: "unused",
					executable: "unused",
					grant: {
						identity: "fixture",
						verify: async () => {
							throw new Error("no runner");
						},
					},
					engineering: {
						schedules: {},
						authorize: () => false,
						queueEnabled: () => false,
						events: {
							ownActorId: 3,
							subscribe: async (_, signal) => {
								signal.addEventListener("abort", closed, { once: true });
								if (fail) throw new Error("sensitive");
							},
						},
					},
				}),
			});
		await expect(start(true)).rejects.toThrow(
			"CI engineering event subscription failed.",
		);
		expect(closed).toHaveBeenCalledTimes(1);
		const handle = await start(false);
		try {
			expect(closed).toHaveBeenCalledTimes(1);
		} finally {
			await Promise.all([handle.stop(), handle.stop()]);
		}
		expect(closed).toHaveBeenCalledTimes(2);
	});

	it.each([true, false])(
		"prints the engineering pilot dashboard only for an enrolled pilot (%s)",
		async (enrolled) => {
			const config = {
				mode: "observe",
				engines: [{ id: "primary", kind: "harness", model: "codex" }],
			};
			const { input } = await serveInput({ ...minimalProject, agent: config });
			const { parseAgentConfig } = await import("@hobo/ci-agent/config");
			const progress: string[] = [];
			const handle = await startCiServe({
				...input,
				env: { HOBO_SESSION_MODE: "required" },
				openStore: memoryStore({
					...appEntries,
					HOBO_CI_ACCOUNT_TOKEN: accountToken,
				}),
				emitProgress: (message) => progress.push(message),
				agentHost: async ({ repository, installationId = 0 }) => {
					const scope = {
						repository,
						installation: installationId,
						host: "offline",
						owner: "synthetic-owner",
						backup: "synthetic-backup",
						policy: "test",
						releaseDigest: "a".repeat(64),
						rollbackDigest: "b".repeat(64),
						dataBoundary: "synthetic only",
						expiresAtMs: Date.now() + 3_600_000,
						windowMs: 3_600_000,
						maxTokens: 100,
						maxComments: 5,
						maxIssues: 1,
						observe: true,
						comments: false,
						issues: false,
					};
					const window = {
						...scope,
						startedAtMs: Date.now(),
						tokens: 0,
						comments: 0,
						issues: 0,
						paused: false,
					};
					return {
						trustedConfig: parseAgentConfig(JSON.stringify(config)),
						authorizeEngine: () => true,
						harnessRunner: async () => {
							throw new Error("no runner");
						},
						engineering: {
							schedules: {},
							authorize: () => false,
							queueEnabled: () => false,
							...(enrolled && {
								pilot: {
									scope,
									verifyScope: () => true,
									window: () => window,
									observations: () => [],
								},
							}),
						},
					};
				},
			});
			await handle.stop();
			const dashboards = progress.filter((line) =>
				line.includes('"agent.pilot'),
			);
			expect(dashboards).toHaveLength(enrolled ? 1 : 0);
			for (const line of dashboards)
				expect(JSON.parse(line)).toMatchObject({
					event: "agent.pilot",
					permitted: { observe: true, comments: false, issues: false },
					roles: ["review", "stewardship", "analytics", "issues"].map(
						(role) => ({ role, state: "unobserved" }),
					),
				});
		},
	);

	it("serves without the agent when there is no block, or with --no-agent", async () => {
		for (const { project, options } of [
			{ project: minimalProject, options: {} },
			{ project: { ...minimalProject, agent }, options: { noAgent: true } },
		]) {
			const { input, agentState } = await serveInput(project);
			const handle = await startCiServe({
				...input,
				options: { ...input.options, ...options },
				env: { HOBO_SESSION_MODE: "required" },
				agentHost: async () => {
					throw new Error("deterministic CI must not need a host");
				},
				openStore: memoryStore({
					...appEntries,
					HOBO_CI_ACCOUNT_TOKEN: accountToken,
				}),
			});
			try {
				expect(
					(await fetch(`http://127.0.0.1:${handle.plan.port}/readyz`)).status,
				).toBe(200);
				expect(await exists(join(agentState, "agent.sqlite"))).toBe(false);
			} finally {
				await handle.stop();
			}
		}
	});

	it("turns relay mode on only from the project's relayJobs.answer", async () => {
		for (const { project, env, answering } of [
			{ project: minimalProject, env: {}, answering: false },
			{
				project: minimalProject,
				env: { HOBO_CI_RELAY_JOBS_ANSWER: "1" },
				answering: false,
			},
			{
				project: { ...minimalProject, relayJobs: { answer: true } },
				env: {},
				answering: true,
			},
		]) {
			const { input, home } = await serveInput(project);
			const handle = await startCiServe({
				...input,
				env,
				openStore: memoryStore({
					...appEntries,
					HOBO_CI_ACCOUNT_TOKEN: accountToken,
				}),
			});
			try {
				const origin = `http://127.0.0.1:${handle.plan.port}`;
				expect((await fetch(`${origin}/readyz`)).status).toBe(200);
				expect(
					await exists(join(home, "ci", "serve", "relay-wiring.sqlite")),
				).toBe(answering);
			} finally {
				await handle.stop();
			}
		}
	});

	it("refuses to serve when the owner's store does not hold the agent's model credential", async () => {
		const { input } = await serveInput({ ...minimalProject, agent });
		await expect(
			startCiServe({
				...input,
				env: { TEST_MODEL_KEY: "in-the-environment" },
				openStore: memoryStore({
					...appEntries,
					HOBO_CI_ACCOUNT_TOKEN: accountToken,
				}),
			}),
		).rejects.toThrow("CI agent credential is not set: owner://TEST_MODEL_KEY");
	});
});

describe("hobo ci serve with the owner's secret store", () => {
	it("does not fall back to another App when a configured store cannot open", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-serve-store-"));
		directories.push(home);
		const env = { XDG_CONFIG_HOME: home };
		const locator = secretStoreLocatorPath(cwd, env);
		await mkdir(dirname(locator), { recursive: true });
		await writeFile(locator, "{}");
		let started = false;
		await expect(
			startCiServe({
				cwd,
				options: {
					environment: "local",
					port: String(await testPort()),
					home,
					installationId: "1",
				},
				env,
				git,
				startRelay: async () => {
					started = true;
					throw new Error("unexpected relay start");
				},
			}),
		).rejects.toThrow(/Cannot open the owner's secret store/u);
		expect(started).toBe(false);
	});

	it("serves the App connection hobo ci up deposited, with nothing on disk", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-serve-store-"));
		directories.push(home);
		const key = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		}).privateKey;
		const secret = "stored-webhook-secret-0123456789abcdef";
		const accountToken = "stored-account-token-0123456789abcdef";
		const { createServer } = await import("node:net");
		const port = await new Promise<number>((resolve, reject) => {
			const server = createServer();
			server.listen(0, "127.0.0.1", () => {
				const picked = ListenAddress.parse(server.address()).port;
				server.close((error) => (error ? reject(error) : resolve(picked)));
			});
		});
		const handle = await startCiServe({
			cwd,
			options: {
				environment: "local",
				port: String(port),
				home,
				installationId: "1",
			},
			env: githubOwnerEnv,
			fetch: fakeAppFetch(),
			git,
			openStore: memoryStore({
				HOBO_CI_SETTINGS: githubSettings,
				HOBO_CI_GITHUB_APP_PRIVATE_KEY: key,
				HOBO_CI_WEBHOOK_SECRET: secret,
				HOBO_CI_GITHUB_APP_CLIENT_SECRET: "client-secret",
				HOBO_CI_GITHUB_APP_CLIENT_ID: "Iv1.client",
				HOBO_CI_GITHUB_APP_ID: "4242",
				HOBO_CI_ACCOUNT_TOKEN: accountToken,
			}),
		});
		try {
			const body = "{}";
			const webhook = await fetch(
				`http://127.0.0.1:${port}/ci/engines/gh-actions/github/webhooks`,
				{
					method: "POST",
					headers: {
						"x-github-event": "ping",
						"x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
					},
					body,
				},
			);
			expect(webhook.status).toBe(202);
			// The key and the secret were handed over in memory: no file holds them.
			const state = join(home, "ci", "serve");
			await expect(readFile(join(state, "github-app.pem"))).rejects.toThrow();
			const control = await readFile(
				join(state, "control-tokens.json"),
				"utf8",
			);
			expect(control).not.toContain(accountToken);
			expect(control).not.toContain(secret);
		} finally {
			await handle.stop();
		}
	});

	it("does not start the relay when the stored App belongs to a different owner", async () => {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-serve-store-"));
		directories.push(home);
		const key = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		}).privateKey;
		let started = false;
		await expect(
			startCiServe({
				cwd,
				options: {
					environment: "local",
					port: String(await testPort()),
					home,
					installationId: "1",
				},
				env: githubOwnerEnv,
				git,
				fetch: fakeAppFetch(99),
				openStore: memoryStore({
					HOBO_CI_SETTINGS: githubSettings,
					HOBO_CI_GITHUB_APP_PRIVATE_KEY: key,
					HOBO_CI_WEBHOOK_SECRET: "stored-webhook-secret-0123456789abcdef",
					HOBO_CI_GITHUB_APP_CLIENT_SECRET: "client-secret",
					HOBO_CI_GITHUB_APP_CLIENT_ID: "Iv1.client",
					HOBO_CI_GITHUB_APP_ID: "4242",
				}),
				startRelay: async () => {
					started = true;
					throw new Error("unexpected relay start");
				},
			}),
		).rejects.toThrow();
		expect(started).toBe(false);
	});
});

function boxConfiguration() {
	return {
		accounts: [
			{
				id: "local-dev",
				maxRuntimeMinutes: 30,
				startupMinutes: 5,
				offers: [
					{
						id: "box",
						provider: "github",
						providerAccountId: "box-github-account",
						runsOn: "ubuntu-24.04",
						priceMicrosPerMinute: 10000,
						concurrency: 1,
						observedAt: "2000-01-01T00:00:00Z",
						validUntil: "2000-01-02T00:00:00Z",
						sourceUrl: "https://example.invalid/usage",
						backend: "gh-actions",
					},
				],
			},
		],
		connections: [
			{
				accountId: "local-dev",
				repository: "example/project",
				repositoryId: 100,
				installationId: 1,
				bridgeWorkflow: "hobo-ci-host.yml",
				bridgeSha: "0000000000000000000000000000000000000000",
				dispatcherActorId: 1,
				runnerGroupId: 1,
				allowedEvents: ["push", "workflow_dispatch"],
				allowedRefs: ["refs/heads/main"],
				trustedRepositoryAcknowledged: true,
				bridgeRef: "hobo-ci-v1",
			},
		],
	};
}

describe("hobo ci serve box configuration", () => {
	async function stateDir() {
		const directory = await mkdtemp(join(tmpdir(), "hobo-ci-serve-state-"));
		directories.push(directory);
		return directory;
	}

	it("seeds an empty configuration when the box names none", async () => {
		const directory = await stateDir();
		const path = await ciServeConfiguration({}, directory);
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual({});
	});

	it("keeps the box's inline configuration as the file the relay and worker read", async () => {
		const directory = await stateDir();
		const path = await ciServeConfiguration(
			{ HOBO_CI_CONFIG_JSON: JSON.stringify(boxConfiguration()) },
			directory,
		);
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual(
			boxConfiguration(),
		);
	});

	const held = "box-held-credential-value";
	const configuration = boxConfiguration();
	const [account] = configuration.accounts;
	const [connection] = configuration.connections;
	it.each([
		["token", { ...configuration, accounts: [{ ...account, token: held }] }],
		[
			"privateKey",
			{ ...configuration, connections: [{ ...connection, privateKey: held }] },
		],
		["webhookSecret", { ...configuration, webhookSecret: held }],
	])("refuses a %s field", async (field, carrying) => {
		const refusal = ciServeConfiguration(
			{ HOBO_CI_CONFIG_JSON: JSON.stringify(carrying) },
			await stateDir(),
		);
		await expect(refusal).rejects.toThrow(
			new RegExp(`HOBO_CI_CONFIG_JSON carries "${field}"`, "u"),
		);
		await expect(refusal).rejects.not.toThrow(new RegExp(held, "u"));
	});

	it("names no value when a field holds the wrong shape", async () => {
		const configuration = boxConfiguration();
		const refusal = ciServeConfiguration(
			{
				HOBO_CI_CONFIG_JSON: JSON.stringify({
					...configuration,
					accounts: [
						{ ...configuration.accounts[0], budgetMicros: "box-held-value" },
					],
				}),
			},
			await stateDir(),
		);
		await expect(refusal).rejects.toThrow(
			/HOBO_CI_CONFIG_JSON is not a CI configuration/u,
		);
		await expect(refusal).rejects.not.toThrow(/box-held-value/u);
	});

	it("refuses both configuration variables at once", async () => {
		const directory = await stateDir();
		await expect(
			ciServeConfiguration(
				{
					HOBO_CI_CONFIG: join(directory, "config.json"),
					HOBO_CI_CONFIG_JSON: "{}",
				},
				directory,
			),
		).rejects.toThrow(/not both/u);
	});
});

describe("hobo ci serve --with-worker", () => {
	async function serveWithWorker(
		workerSource: string,
		boxEnv: NodeJS.ProcessEnv = {},
	) {
		const cwd = await projectRoot();
		const home = await mkdtemp(join(tmpdir(), "hobo-ci-serve-worker-"));
		directories.push(home);
		const workerScript = join(home, "worker.mjs");
		await writeFile(workerScript, workerSource);
		const key = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		}).privateKey;
		const { createServer } = await import("node:net");
		const port = await new Promise<number>((resolve, reject) => {
			const server = createServer();
			server.listen(0, "127.0.0.1", () => {
				const picked = ListenAddress.parse(server.address()).port;
				server.close((error) => (error ? reject(error) : resolve(picked)));
			});
		});
		const report = join(home, "worker-report.json");
		return {
			report,
			start: () =>
				startCiServe({
					cwd,
					options: {
						environment: "local",
						port: String(port),
						home,
						installationId: "1",
						withWorker: true,
					},
					env: {
						...githubOwnerEnv,
						WORKER_REPORT: report,
						HOBO_CI_WORKER_START_TIMEOUT_MS: "20000",
						...boxEnv,
					},
					git,
					fetch: fakeAppFetch(),
					workerScript,
					openStore: memoryStore({
						HOBO_CI_SETTINGS: githubSettings,
						HOBO_CI_GITHUB_APP_PRIVATE_KEY: key,
						HOBO_CI_WEBHOOK_SECRET: "stored-webhook-secret-0123456789abcdef",
						HOBO_CI_GITHUB_APP_CLIENT_SECRET: "client-secret",
						HOBO_CI_GITHUB_APP_CLIENT_ID: "Iv1.client",
						HOBO_CI_GITHUB_APP_ID: "4242",
						HOBO_CI_ACCOUNT_TOKEN: "stored-account-token-0123456789abcdef",
					}),
				}),
		};
	}

	it("hands the worker its App key on a pipe, never its environment, and waits until it starts", async () => {
		// The worker reads the handed secrets the way the real one does.
		const { report, start } = await serveWithWorker(`
import { readFileSync, writeFileSync } from "node:fs";
const handed = JSON.parse(readFileSync(Number(process.env.HOBO_CI_WORKER_SECRETS_FD), "utf8"));
const envText = JSON.stringify(process.env);
writeFileSync(process.env.WORKER_REPORT, JSON.stringify({
	keyHanded: handed.githubAppPrivateKey.includes("PRIVATE KEY"),
	secretHanded: handed.webhookSecret.length >= 32,
	keyInEnv: envText.includes("PRIVATE KEY") || "HOBO_CI_GITHUB_APP_KEY_FILE" in process.env,
	secretInEnv: envText.includes("stored-webhook-secret"),
	appId: process.env.HOBO_CI_GITHUB_APP_ID,
}));
console.error(JSON.stringify({ event: "hobo_ci_isolated_worker_started" }));
setInterval(() => {}, 1000);
`);
		const handle = await start();
		try {
			expect(JSON.parse(await readFile(report, "utf8"))).toEqual({
				keyHanded: true,
				secretHanded: true,
				keyInEnv: false,
				secretInEnv: false,
				appId: "4242",
			});
		} finally {
			await handle.stop();
		}
	});

	it("hands the box's accounts and connections to the relay and the worker", async () => {
		const box = await mkdtemp(join(tmpdir(), "hobo-ci-serve-box-"));
		directories.push(box);
		const boxConfig = join(box, "config.json");
		await writeFile(boxConfig, JSON.stringify(boxConfiguration()));
		const { report, start } = await serveWithWorker(
			`
import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(process.env.WORKER_REPORT, JSON.stringify({
	path: process.env.HOBO_CI_CONFIG,
	configuration: JSON.parse(readFileSync(process.env.HOBO_CI_CONFIG, "utf8")),
}));
console.error(JSON.stringify({ event: "hobo_ci_isolated_worker_started" }));
setInterval(() => {}, 1000);
`,
			{ HOBO_CI_CONFIG: boxConfig },
		);
		const handle = await start();
		try {
			expect(JSON.parse(await readFile(report, "utf8"))).toEqual({
				path: boxConfig,
				configuration: boxConfiguration(),
			});
		} finally {
			await handle.stop();
		}
	});

	it("refuses a box configuration that carries a credential, naming the field and not its value", async () => {
		const configuration = boxConfiguration();
		const { start } = await serveWithWorker("process.exit(9);\n", {
			HOBO_CI_CONFIG_JSON: JSON.stringify({
				...configuration,
				accounts: [
					{ ...configuration.accounts[0], token: "box-held-token-value" },
				],
			}),
		});
		const refused = start();
		await expect(refused).rejects.toThrow(
			/HOBO_CI_CONFIG_JSON carries "token".*secret store/u,
		);
		await expect(refused).rejects.not.toThrow(/box-held-token-value/u);
	});

	it("does not report serving when the worker exits before it starts", async () => {
		const { start } = await serveWithWorker("process.exit(4);\n");
		await expect(start()).rejects.toThrow(
			/CI worker exited before it started \(exit 4\)/u,
		);
	});
});

describe("hobo ci serve pull admission", () => {
	const connection = (repository: string, installationId: number) =>
		create(ConnectionSchema, {
			accountId: "local-dev",
			repository,
			repositoryId: installationId * 100,
			installationId,
		});
	function setup(
		connections: ReturnType<typeof connection>[],
		wiring?: Pick<RelayWiring, "afterPoll">,
	) {
		const reads: string[] = [];
		const github = {
			async request(installationId: number, path: string) {
				reads.push(`${installationId} ${path}`);
				if (path.includes("/jobs?"))
					return Response.json({
						jobs: [
							{
								id: 70,
								run_id: 7,
								run_attempt: 1,
								status: "queued",
								labels: ["hobo-trunk"],
								name: "build",
							},
							{
								id: 71,
								run_id: 7,
								run_attempt: 1,
								status: "queued",
								labels: ["ubuntu-latest"],
								name: "lint",
							},
						],
					});
				return Response.json({
					workflow_runs: path.includes("status=queued")
						? [{ id: 7, run_attempt: 1, status: "queued", event: "push" }]
						: [],
				});
			},
		};
		const deliveries: { deliveryId: string; body: string }[] = [];
		const progress: string[] = [];
		const admission = startPullAdmission({
			github,
			relay: {
				runtime: {
					admissionOrder: createAdmissionOrder(github),
					async ingestWebhook(delivery) {
						deliveries.push({
							deliveryId: delivery.deliveryId,
							body: Buffer.from(delivery.rawBody).toString("utf8"),
						});
						return "accepted";
					},
				},
				store: {
					configuration: async () =>
						create(ConfigurationStateSchema, {
							revision: 1,
							configuration: create(ConfigurationSchema, { connections }),
						}),
				},
				wiring,
			},
			repository: "Example/Project",
			installationId: 1,
			// The test drives each poll itself.
			intervalMs: 3_600_000,
			emitProgress: (line) => progress.push(line),
		});
		return { admission, reads, deliveries, progress };
	}

	it("hands the served repository's queued hobo and hobo-trunk jobs to the relay inbox", async () => {
		const h = setup([
			connection("example/project", 1),
			connection("example/other", 1),
			connection("example/project", 2),
		]);
		try {
			await h.admission.poll();
			// Only the repository and installation this serve was started for are read.
			expect(h.reads.length).toBeGreaterThan(0);
			expect(
				h.reads.every((read) =>
					read.startsWith("1 /repos/example/project/actions/runs"),
				),
			).toBe(true);
			expect(h.deliveries).toHaveLength(1);
			expect(h.deliveries[0]?.deliveryId).toBe("poll-70-1-q");
			expect(JSON.parse(h.deliveries[0]?.body ?? "null")).toMatchObject({
				action: "queued",
				installation: { id: 1 },
				repository: { id: 100, full_name: "example/project" },
				workflow_job: { id: 70, run_id: 7, labels: ["hobo-trunk"] },
			});
			expect(h.progress).toEqual([
				"poll-admission: 1 accepted, 0 refused, 0 GitHub read errors",
			]);
		} finally {
			h.admission.stop();
		}
	});

	it("runs relay mode's pass after each poll, over the served repository only", async () => {
		const passes: string[][] = [];
		const h = setup(
			[connection("example/project", 1), connection("example/other", 1)],
			{
				afterPoll: async (connections) => {
					passes.push(
						connections.map(
							(served) => `${served.installationId} ${served.repository}`,
						),
					);
					return undefined;
				},
			},
		);
		try {
			await h.admission.poll();
			await vi.waitFor(() => expect(passes).toEqual([["1 example/project"]]));
		} finally {
			h.admission.stop();
		}
	});

	it("asks GitHub nothing more for relay mode when its flag is off", async () => {
		const without = setup([connection("example/project", 1)]);
		const wiring = createRelayWiring({
			flags: RELAY_WIRING_OFF,
			github: {
				request: async () => {
					throw new Error("relay mode is off: no request expected");
				},
			},
			connections: async () => [],
			database: ":memory:",
			node: "test",
		});
		const withOff = setup([connection("example/project", 1)], wiring);
		try {
			await Promise.all([without.admission.poll(), withOff.admission.poll()]);
			expect(withOff.reads).toEqual(without.reads);
			expect(await wiring.afterPoll([])).toBeUndefined();
		} finally {
			without.admission.stop();
			withOff.admission.stop();
			wiring.close();
		}
	});

	it("reads nothing from GitHub until the relay holds a connection for the repository", async () => {
		const h = setup([connection("example/other", 1)]);
		try {
			await h.admission.poll();
			expect(h.reads).toEqual([]);
			expect(h.deliveries).toEqual([]);
			expect(h.progress).toEqual([]);
		} finally {
			h.admission.stop();
		}
	});
});
