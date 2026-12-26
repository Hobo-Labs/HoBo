import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGithubAppManifest } from "@hobo/ci-gh-actions";
import { type CommandResult, createHoboCli } from "@hobo/commands";
import { createMemorySecretsPort, type SecretsPort } from "@hobo/identity-core";
import {
	type InfisicalClient,
	InfisicalError,
	parseInfisicalBinding,
} from "@hobo/secrets-infisical";
import { describe, expect, it } from "vitest";
import {
	APP_CREDENTIAL_KEYS,
	OWNER_HAND_OFF_REQUIRED,
	runCiAppCreate,
	runCiAppDeposit,
} from "../src/ci-app-create.js";
import { createCiCommand } from "../src/ci-command.js";
import {
	keepInOwnerStore,
	ownerStoreStandIn,
} from "./support/owner-store-stand-in.js";

const RELAY = "https://hobo-ci.example.com";
const OWNER = 145080887;
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();
const SECRETS = {
	webhook: "webhook-secret-from-github-0123456789",
	client: "client-secret-from-github-0123456789",
};

const reviewed = createGithubAppManifest({
	name: "HoBo CI",
	relayUrl: RELAY,
	manifestCallbackUrl: `${RELAY}/ci/app-bootstrap/callback`,
	installationCallbackUrl: `${RELAY}/ci/app-registration/install-callback`,
});
const app = (ownerId = OWNER) => ({
	id: 4242,
	slug: "hobo-ci-test",
	owner: { id: ownerId, type: "User" },
	external_url: `${RELAY}/`,
	permissions: { ...reviewed.defaultPermissions },
	events: [...reviewed.defaultEvents],
});

/** GitHub's conversion and the App endpoints verification reads. */
function github(ownerId = OWNER) {
	const calls: string[] = [];
	const fetchStub: typeof fetch = async (input, init) => {
		const url = String(input);
		calls.push(`${init?.method ?? "GET"} ${url}`);
		if (
			url === "https://api.github.com/app-manifests/one-time-code/conversions"
		)
			return Response.json(
				{
					...app(ownerId),
					pem,
					webhook_secret: SECRETS.webhook,
					client_id: "Iv23liTestClient",
					client_secret: SECRETS.client,
				},
				{ status: 201 },
			);
		if (url === "https://api.github.com/app")
			return Response.json(app(ownerId));
		if (url === "https://api.github.com/app/hook/config")
			return Response.json({
				url: `${RELAY}/ci/github/webhooks`,
				content_type: "json",
				insecure_ssl: "0",
			});
		return new Response(null, { status: 404 });
	};
	return { fetch: fetchStub, calls };
}

/** Plays the person in the browser: reads the form, then follows GitHub's redirect. */
function browser(options: { state?: string; code?: string } = {}) {
	const pages: string[] = [];
	const done: Promise<void>[] = [];
	const open = (url: string) => {
		done.push(
			(async () => {
				const page = await (await fetch(url)).text();
				pages.push(page);
				const state =
					options.state ?? /[?&]state=([A-Za-z0-9_-]+)"/u.exec(page)?.[1];
				const manifest = JSON.parse(
					(/name="manifest" value="([^"]*)"/u.exec(page)?.[1] ?? "")
						.replaceAll("&quot;", '"')
						.replaceAll("&amp;", "&"),
				);
				const callback = new URL(manifest.redirect_url);
				callback.searchParams.set("code", options.code ?? "one-time-code");
				callback.searchParams.set("state", state ?? "");
				await fetch(callback);
			})(),
		);
	};
	return { open, pages, done };
}

function store(
	failures: { count: number } = { count: 0 },
	signOutFails = false,
	foreign: { names: readonly string[] } = { names: [] },
) {
	const memory = createMemorySecretsPort();
	const requireOwn = (names: readonly string[]) => {
		const unmarked = names.filter((name) => foreign.names.includes(name));
		if (unmarked.length > 0)
			throw new InfisicalError("update secret", "ownership-unproven", {
				detail: `${unmarked.join(", ")} lack managed-by=hobo`,
			});
	};
	const port: SecretsPort = {
		...memory,
		kind: "infisical",
		async put(name, value) {
			if (failures.count > 0) {
				failures.count--;
				throw new InfisicalError("write secret", "forbidden", { status: 403 });
			}
			requireOwn([name]);
			return memory.put(name, value);
		},
	};
	let signOuts = 0;
	const client: InfisicalClient = {
		binding: parseInfisicalBinding({
			projectId: "proj-1",
			environment: "prod",
			secretPath: "/hobo-ci-relay",
		}),
		async listSecretNames() {
			return memory.names().map((secretKey) => ({ secretKey, version: 1 }));
		},
		listSecrets: () => Promise.reject(new Error("unused")),
		getSecret: () => Promise.reject(new Error("unused")),
		putSecret: () => Promise.reject(new Error("unused")),
		proveWritable: async (names) => requireOwn(names),
		async signOut() {
			signOuts++;
			return signOutFails
				? {
						signedOut: false,
						error: new InfisicalError("revoke token", "unavailable", {
							status: 503,
						}),
					}
				: { signedOut: true };
		},
		signIn: () => Promise.reject(new Error("unused")),
		revoke: () => Promise.reject(new Error("unused")),
		forBinding() {
			throw new Error("unused");
		},
	};
	return {
		client,
		port,
		memory,
		signOuts: () => signOuts,
		async value(name: string) {
			const result = await memory.access(name);
			return result.status === "ok" ? result.material : undefined;
		},
	};
}

function expectNoSecret(text: string) {
	expect(text).not.toContain("PRIVATE KEY");
	expect(text).not.toContain(SECRETS.webhook);
	expect(text).not.toContain(SECRETS.client);
}

async function run(
	overrides: Partial<Parameters<typeof runCiAppCreate>[0]> = {},
	githubFake = github(),
	people = browser(),
) {
	const progress: string[] = [];
	const result: CommandResult = await runCiAppCreate({
		relay: RELAY,
		ownerId: String(OWNER),
		replace: false,
		interactive: false,
		env: {},
		emitProgress: (message) => progress.push(message),
		fetch: githubFake.fetch,
		openBrowser: people.open,
		sleep: async () => {},
		...overrides,
	});
	await Promise.all(people.done);
	for (const line of [
		...progress,
		result.message ?? "",
		JSON.stringify(result),
	])
		expectNoSecret(line);
	return { result, progress, people, githubFake };
}

describe("hobo ci app create", () => {
	it("creates the App and deposits every credential in the config service", async () => {
		const service = store();
		const { result, people, githubFake } = await run({
			configService: service,
		});
		expect(result.ok).not.toBe(false);
		expect(await service.value("HOBO_CI_GITHUB_APP_PRIVATE_KEY")).toBe(pem);
		expect(await service.value("HOBO_CI_WEBHOOK_SECRET")).toBe(SECRETS.webhook);
		expect(await service.value("HOBO_CI_GITHUB_APP_CLIENT_SECRET")).toBe(
			SECRETS.client,
		);
		expect(await service.value("HOBO_CI_GITHUB_APP_CLIENT_ID")).toBe(
			"Iv23liTestClient",
		);
		expect(await service.value("HOBO_CI_GITHUB_APP_ID")).toBe("4242");
		expect(result.message).toContain(
			"https://github.com/apps/hobo-ci-test/installations/new",
		);
		expect(result.data).toMatchObject({
			appId: 4242,
			refs: {
				HOBO_CI_GITHUB_APP_PRIVATE_KEY:
					"infisical://proj-1/prod/hobo-ci-relay/HOBO_CI_GITHUB_APP_PRIVATE_KEY",
			},
		});
		// The form posts the reviewed manifest to GitHub, redirecting to this machine.
		expect(people.pages[0]).toContain(
			'action="https://github.com/settings/apps/new?state=',
		);
		expect(githubFake.calls[0]).toBe(
			"POST https://api.github.com/app-manifests/one-time-code/conversions",
		);
	});

	it("retries a failed deposit from memory, then succeeds", async () => {
		const service = store({ count: 2 });
		const { result, progress } = await run({
			configService: service,
			depositAttempts: 3,
		});
		expect(result.ok).not.toBe(false);
		expect(progress.filter((line) => line.includes("Retrying"))).toHaveLength(
			2,
		);
		expect(service.signOuts()).toBe(3);
		expect(service.memory.names().length).toBe(APP_CREDENTIAL_KEYS.length);
	});

	it("reports an Infisical access token whose revoke was not confirmed", async () => {
		const service = store({ count: 0 }, true);
		const { result } = await run({ configService: service });
		expect(result.ok).not.toBe(false);
		expect(service.memory.names().length).toBe(APP_CREDENTIAL_KEYS.length);
		expect(service.signOuts()).toBe(1);
		expect(result.message).toContain(
			"The Infisical access token this run signed in with was not revoked (unavailable)",
		);
		expect(result.remediation).toHaveLength(1);
	});

	it("explains a deposit that cannot succeed, naming what was stored", async () => {
		const service = store({ count: 100 });
		const { result } = await run({
			configService: service,
			depositAttempts: 2,
		});
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CI_APP_DEPOSIT_FAILED",
		});
		expect(result.message).toContain("forbidden");
		expect(result.message).toContain(
			"https://github.com/settings/apps/hobo-ci-test/advanced",
		);
		expect(result.message).toContain("cannot be repeated");
		expect(service.memory.names()).toEqual([]);
	});

	it("lets the person fix Infisical and retry, or discard", async () => {
		const retried = store({ count: 1 });
		const questions: string[] = [];
		const ok = await run({
			configService: retried,
			interactive: true,
			prompt: async (question) => {
				questions.push(question);
				return "";
			},
		});
		expect(ok.result.ok).not.toBe(false);
		expect(questions).toHaveLength(1);
		expectNoSecret(questions[0] ?? "");

		const discarded = await run({
			configService: store({ count: 100 }),
			interactive: true,
			prompt: async () => "discard",
		});
		expect(discarded.result.code).toBe("HOBO_CI_APP_DEPOSIT_FAILED");
	});

	it("refuses to replace an App's credentials without --yes, before GitHub", async () => {
		const service = store();
		await service.memory.put("HOBO_CI_GITHUB_APP_ID", "1");
		const people = browser();
		const { result } = await run({ configService: service }, github(), people);
		expect(result.code).toBe("HOBO_CI_APP_EXISTS");
		expect(people.pages).toEqual([]);
	});

	it("names every entry HoBo cannot tell it made before GitHub creates an App", async () => {
		const names = ["HOBO_CI_GITHUB_APP_ID", "HOBO_CI_WEBHOOK_SECRET"];
		const service = store({ count: 0 }, false, { names });
		for (const name of names) await service.memory.put(name, "owner's");
		const { result, people, githubFake } = await run({
			configService: service,
			replace: true,
		});
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_OWNERSHIP_UNPROVEN",
		});
		for (const name of names) expect(result.message).toContain(name);
		expect(people.pages).toEqual([]);
		expect(githubFake.calls).toEqual([]);
	});

	it("does not retry a deposit into an entry that turned out not to be HoBo's", async () => {
		const names: string[] = [];
		const service = store({ count: 0 }, false, { names });
		const { result, progress } = await run({
			configService: service,
			depositAttempts: 5,
			fetch: async (input, init) => {
				names.push("HOBO_CI_WEBHOOK_SECRET");
				return github().fetch(input, init);
			},
		});
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CI_APP_DEPOSIT_FAILED",
		});
		expect(result.message).toContain(
			"HOBO_CI_WEBHOOK_SECRET lack managed-by=hobo",
		);
		expect(progress.join("\n")).not.toContain("Retrying");
	});

	it("deposits nothing when the converted App is not the reviewed one", async () => {
		const service = store();
		const { result } = await run({ configService: service }, github(999));
		expect(result.code).toBe("HOBO_CI_APP_UNVERIFIED");
		expect(result.message).toContain("advanced");
		expect(service.memory.names()).toEqual([]);
	});

	it("accepts an App registered through the store only with every permission the form asked for", async () => {
		const register = async (permissions: Record<string, string>) => {
			const service = store();
			const people = github();
			const { result } = await run({
				configService: service,
				handOff: true,
				handOffMode: "store",
				sleep: async () => {
					await service.memory.put("HOBO_CI_GITHUB_APP_ID", "4242");
					await service.memory.put("HOBO_CI_GITHUB_APP_PRIVATE_KEY", pem);
					await service.memory.put("HOBO_CI_WEBHOOK_SECRET", SECRETS.webhook);
					await service.memory.put(
						"HOBO_CI_GITHUB_APP_CLIENT_ID",
						"Iv23liTestClient",
					);
					await service.memory.put(
						"HOBO_CI_GITHUB_APP_CLIENT_SECRET",
						SECRETS.client,
					);
				},
				fetch: async (input, init) =>
					String(input) === "https://api.github.com/app"
						? Response.json({ ...app(), permissions })
						: people.fetch(input, init),
			});
			return result;
		};
		const { checks, ...withoutChecks } = reviewed.defaultPermissions;
		expect(checks).toBe("read");
		expect(await register({ ...withoutChecks })).toMatchObject({
			ok: false,
			code: "HOBO_CI_APP_UNVERIFIED",
		});
		expect(await register({ ...reviewed.defaultPermissions })).toMatchObject({
			data: { appId: 4242, handoff: "store" },
		});
	});

	it("waits for the new App's credentials when the store still holds the replaced App's", async () => {
		const service = store();
		const entries = [
			["HOBO_CI_GITHUB_APP_ID", "4242"],
			["HOBO_CI_GITHUB_APP_PRIVATE_KEY", pem],
			["HOBO_CI_GITHUB_APP_CLIENT_ID", "Iv23liTestClient"],
			["HOBO_CI_GITHUB_APP_CLIENT_SECRET", SECRETS.client],
		] as const;
		for (const [name] of entries) await service.memory.put(name, "1");
		await service.memory.put("HOBO_CI_WEBHOOK_SECRET", SECRETS.webhook);
		const pending = [...entries];
		const people = github();
		const checked: number[] = [];
		const { result, progress } = await run({
			configService: service,
			replace: true,
			handOff: true,
			handOffMode: "store",
			sleep: async () => {
				const next = pending.shift();
				if (next) await service.memory.put(...next);
			},
			fetch: async (input, init) => {
				checked.push(pending.length);
				return people.fetch(input, init);
			},
		});
		expect(result).toMatchObject({ data: { appId: 4242, handoff: "store" } });
		expect(checked.every((left) => left === 0)).toBe(true);
		expect(progress.join("\n")).toContain("the App being replaced");
		expect(progress.join("\n")).toContain("managed-by=hobo");
	});

	it("stores nothing when GitHub refuses the conversion or answers unreadably", async () => {
		for (const answer of [
			() => new Response(null, { status: 404 }),
			() => Response.json({ id: "not a number" }, { status: 201 }),
			() => {
				throw new Error("offline");
			},
		]) {
			const service = store();
			const { result } = await run(
				{ configService: service },
				{ ...github(), fetch: async () => answer() },
			);
			expect(result).toMatchObject({
				ok: false,
				code: "HOBO_CI_APP_CONVERSION_UNCERTAIN",
			});
			expect(service.memory.names()).toEqual([]);
		}
	});

	it("ignores a callback with the wrong state and times out", async () => {
		const service = store();
		const { result } = await run(
			{ configService: service, callbackTimeoutMs: 300 },
			github(),
			browser({ state: "x".repeat(43) }),
		);
		expect(result.code).toBe("HOBO_CI_APP_TIMEOUT");
		expect(service.memory.names()).toEqual([]);
	});

	it("signs in to Infisical only through the owner hand-off, never with a token from the environment", async () => {
		const { result } = await run({
			env: {
				INFISICAL_PROJECT_ID: "p",
				INFISICAL_ENVIRONMENT: "prod",
				INFISICAL_TOKEN: "synthetic-environment-token",
			},
		});
		expect(result.code).toBe("HOBO_CI_CONFIG_SERVICE_UNCONFIGURED");
		expect(result.message).toBe(OWNER_HAND_OFF_REQUIRED);
	});

	it("is reachable as hobo ci app create, with usage errors for missing input", async () => {
		const cli = createHoboCli({
			commands: { ci: createCiCommand({ env: {}, interactive: false }) },
		});
		const call = async (args: string[]) => {
			const result = await cli.run(["ci", ...args], { cwd: process.cwd() });
			expect(result.exitCode).not.toBe(0);
			return `${result.stdout}${result.stderr}`;
		};
		expect(await call(["app", "create"])).toContain("--relay");
		expect(await call(["app", "create", "--relay", RELAY])).toContain(
			"--owner-id",
		);
		expect(await call(["app", "list"])).toContain("hobo ci app create");
		expect(await call(["app", "create", "--installation-id", "1"])).toContain(
			"does not apply",
		);
		expect(await call(["status", "--owner-id", "1"])).toContain(
			"only applies to hobo ci app create",
		);
		const help = await cli.run(["ci"], { cwd: process.cwd() });
		expect(help.stdout).toContain("hobo ci app create");
	});

	it.each([
		["--hand-off", "--json"],
		["--hand-off", "-q"],
		["--receiver", "ngrok", "--json"],
		["--receiver", "ngrok", "-q"],
	])(
		"refuses a hand-off whose progress would be hidden: %s",
		async (...flags) => {
			let contacted = false;
			const cli = createHoboCli({
				commands: {
					ci: createCiCommand({
						env: {},
						interactive: false,
						fetch: async () => {
							contacted = true;
							return new Response(null, { status: 500 });
						},
					}),
				},
			});
			const result = await cli.run(
				[
					"ci",
					"app",
					"create",
					"--relay",
					RELAY,
					"--owner-id",
					"123",
					...flags,
				],
				{ cwd: process.cwd() },
			);
			expect(result.exitCode).toBe(2);
			expect(`${result.stdout}${result.stderr}`).toContain(
				"Omit --json and -q",
			);
			expect(contacted).toBe(false);
		},
	);
});

describe("secretless first: the App's credentials go from GitHub to the store with no person holding them", () => {
	it("--via-workflow hands the one-time code to the app-credentials workflow and touches no credential", async () => {
		const handed: Readonly<Record<string, string>>[] = [];
		const githubFake = github();
		const { result } = await run(
			{
				viaWorkflow: true,
				dispatchWorkflow: async (inputs) => {
					handed.push(inputs);
				},
			},
			githubFake,
		);
		expect(result.ok).not.toBe(false);
		expect(handed).toEqual([
			{ manifest_code: "one-time-code", relay: RELAY, owner_id: String(OWNER) },
		]);
		// No conversion here: the credentials never exist on this machine.
		expect(githubFake.calls).toEqual([]);
		expect(result.message).toContain("app-credentials.yml");
	});

	async function depositInWorkflow(foreign: readonly string[] = []) {
		const dir = mkdtempSync(path.join(tmpdir(), "hobo-deposit-"));
		try {
			keepInOwnerStore(
				dir,
				JSON.stringify({
					kind: "infisical-cloud-attach",
					endpoint: "https://infisical.test",
					projectId: "proj-runtime",
					deployProjectId: "proj-deploy",
					environment: "prod",
					secretPath: "/hobo-ci-relay",
					relayIdentityId: "relay-identity",
					deployIdentityId: "ci-writer-identity",
					deployCredentialIdentityId: "ci-reader-identity",
					claimBundleId: "secret-store:hobo-ci-relay:connect-1",
					claimState: "claimed",
					deployOidcSubject:
						"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:hobo-ci-app-credentials",
				}),
			);
			const githubFake = github();
			const written = new Map<string, string>();
			const requests: string[] = [];
			const fetchAll: typeof fetch = async (input, init) => {
				const url = String(input);
				if (url.startsWith("https://api.github.com/"))
					return githubFake.fetch(input, init);
				const { pathname, search } = new URL(url);
				requests.push(
					`${init?.method ?? "GET"} ${pathname}${pathname.startsWith("/api/v4/") ? search : ""}`,
				);
				if (url.startsWith("https://token.actions.example.test/"))
					return Response.json({
						value: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvIn0.c2lnbmF0dXJl",
					});
				if (url.endsWith("/api/v1/auth/oidc-auth/login")) {
					const body = JSON.parse(String(init?.body));
					expect(body.identityId).toBe("ci-writer-identity");
					return Response.json({
						accessToken: "synthetic-writer-access",
						expiresIn: 600,
						accessTokenMaxTTL: 600,
						tokenType: "Bearer",
					});
				}
				if (url.endsWith("/api/v1/auth/token/revoke")) {
					expect(JSON.parse(String(init?.body))).toEqual({
						accessToken: "synthetic-writer-access",
					});
					return Response.json({
						message: "Successfully revoked access token",
					});
				}
				const name = decodeURIComponent(
					new URL(url).pathname.replace("/api/v4/secrets/", ""),
				);
				if ((init?.method ?? "GET") === "GET" && foreign.includes(name))
					return Response.json({
						secret: {
							secretKey: name,
							secretValue: "<hidden-by-infisical>",
							secretValueHidden: true,
							version: 1,
							type: "shared",
							secretMetadata: [],
						},
					});
				if (init?.method !== "POST")
					return Response.json({ statusCode: 404 }, { status: 404 });
				written.set(name, JSON.parse(String(init?.body)).secretValue);
				return Response.json({
					secret: {
						secretKey: name,
						secretValue: "<hidden>",
						version: 1,
						type: "shared",
					},
				});
			};
			const progress: string[] = [];
			const result = await runCiAppDeposit({
				cwd: dir,
				bindingStore: ownerStoreStandIn(dir),
				relay: RELAY,
				ownerId: String(OWNER),
				env: {
					HOBO_APP_MANIFEST_CODE: "one-time-code",
					ACTIONS_ID_TOKEN_REQUEST_URL:
						"https://token.actions.example.test/token?api-version=2.0",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request-token",
				},
				emitProgress: (line) => progress.push(line),
				fetch: fetchAll,
				sleep: async () => {},
			});
			for (const line of [...progress, JSON.stringify(result)])
				expectNoSecret(line);
			return { result, written, requests, github: githubFake.calls };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("app deposit converts in the workflow and writes as the CI writer over GitHub OIDC", async () => {
		const { result, written, requests } = await depositInWorkflow();
		expect(result.ok).not.toBe(false);
		expect(written.get("HOBO_CI_GITHUB_APP_PRIVATE_KEY")).toBe(pem);
		expect(written.get("HOBO_CI_WEBHOOK_SECRET")).toBe(SECRETS.webhook);
		expect([...written.keys()].sort()).toEqual([...APP_CREDENTIAL_KEYS].sort());
		const reads = requests.filter((line) => line.startsWith("GET /api/v4/"));
		expect(reads.length).toBeGreaterThan(0);
		for (const read of reads) expect(read).toContain("viewSecretValue=false");
		expect(requests.at(-1)).toBe("POST /api/v1/auth/token/revoke");
	});

	it("app deposit keeps GitHub's one-time code when an entry is not HoBo's, naming each", async () => {
		const names = ["HOBO_CI_GITHUB_APP_ID", "HOBO_CI_WEBHOOK_SECRET"];
		const { result, written, github } = await depositInWorkflow(names);
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_OWNERSHIP_UNPROVEN",
		});
		for (const name of names) expect(result.message).toContain(name);
		expect(github).toEqual([]);
		expect(written.size).toBe(0);
	});

	it("app deposit fails closed without the owner's store session, naming choose_secret_store", async () => {
		const result = await runCiAppDeposit({
			cwd: process.cwd(),
			relay: RELAY,
			ownerId: String(OWNER),
			env: { HOBO_APP_MANIFEST_CODE: "one-time-code" },
			emitProgress: () => {},
		});
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_SESSION_REQUIRED",
			message: expect.stringContaining("choose_secret_store"),
		});
	});

	it("app deposit refuses what it was not given, or a store that holds no usable binding", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "hobo-deposit-"));
		const given = {
			cwd: dir,
			bindingStore: ownerStoreStandIn(dir),
			relay: RELAY,
			ownerId: String(OWNER),
			env: { HOBO_APP_MANIFEST_CODE: "one-time-code" },
			emitProgress: () => {},
			fetch: async () => {
				throw new Error("nothing may be asked");
			},
		};
		try {
			for (const [expected, changed] of [
				["HOBO_APP_MANIFEST_CODE", { env: {} }],
				["--relay", { relay: undefined }],
				["--relay", { relay: "not an origin" }],
				["--relay", { relay: `${RELAY}/path?query=1` }],
				["--owner-id", { ownerId: undefined }],
				["--owner-id", { ownerId: "0" }],
				["connect the store first", {}],
			] as const) {
				const result = await runCiAppDeposit({ ...given, ...changed });
				expect(result.ok, expected).toBe(false);
				expect(result.message).toContain(expected);
			}
			keepInOwnerStore(dir, JSON.stringify({ kind: "unheard-of" }));
			expect(await runCiAppDeposit(given)).toMatchObject({
				ok: false,
				code: "HOBO_CI_CONFIG_SERVICE_UNCONFIGURED",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
