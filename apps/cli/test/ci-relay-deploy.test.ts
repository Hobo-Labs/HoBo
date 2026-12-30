import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CredentialResolver } from "@hobo/cd-core";
import type { VercelFetch } from "@hobo/cloud-vercel/deployment-client";
import { createHoboCli } from "@hobo/commands";
import type { HttpTransport } from "@hobo/core";
import { repoPath } from "@hobo/repo-root";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadDeliveryFile } from "../src/cd-delivery-module.js";
import { createCiCommand } from "../src/ci-command.js";
import { RELAY_DELIVERY_FILE } from "../src/ci-relay-delivery.js";
import { relayVercelExecutable } from "../src/ci-relay-deploy.js";
import { RELAY_DEPLOY_TOKEN_REF } from "../src/ci-relay-deploy-credential.js";
import {
	provisionRelayAttachments,
	type VercelCliRunner,
} from "../src/ci-relay-provision.js";
import { recordVerifiedPreviewRecords } from "../src/ci-relay-verify.js";
import { isJsonObject, type JsonObject, parseJsonObject } from "../src/json.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";
import { loadRelayYard } from "../src/platform/ci-relay-yard.js";
import { repositoryRoot } from "../src/vercel-prebuilt.js";
import {
	keepInOwnerStore,
	ownerStoreEntries,
	syntheticRelayBinding,
} from "./support/owner-store-stand-in.js";
import {
	fakeVercelBuild,
	fixtureCheckout,
	prebuiltVercel,
} from "./support/prebuilt-vercel.js";
import { createRelayCheckout } from "./support/relay-project.js";

const RELAY_DIR = repoPath(import.meta.url, "apps/relay/");
const TOKEN = "synthetic-token-0123";
/** Pact corpus uses `team_hobo`; override the committed binding team in tests. */
const TEAM = "team_hobo";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const linkRelayModules = (target: string) =>
	symlinkSync(join(RELAY_DIR, "node_modules"), target, "dir");
const { root: relayRoot, project: relayFixtureDir } = createRelayCheckout(
	RELAY_DIR,
	linkRelayModules,
);
const OWNER_STORE = mkdtempSync(join(tmpdir(), "hobo-owner-store-"));
keepInOwnerStore(OWNER_STORE, syntheticRelayBinding());

it("resolves the explicit, workspace, and PATH Vercel CLI options in order", () => {
	const bin = join(OWNER_STORE, "tools/vercel-cli/node_modules/.bin");
	const executable = join(bin, "vercel");
	expect(relayVercelExecutable({}, OWNER_STORE)).toBe("vercel");
	mkdirSync(bin, { recursive: true });
	writeFileSync(executable, "");
	expect(relayVercelExecutable({}, OWNER_STORE)).toBe(executable);
	expect(
		relayVercelExecutable({ HOBO_VERCEL_CLI: "/explicit/vercel" }, OWNER_STORE),
	).toBe("/explicit/vercel");
});
const CREDENTIAL_FREE_OWNER_STORE = mkdtempSync(
	join(tmpdir(), "hobo-owner-store-"),
);
keepInOwnerStore(
	CREDENTIAL_FREE_OWNER_STORE,
	syntheticRelayBinding("credential-free"),
);
const EMPTY_OWNER_STORE = mkdtempSync(join(tmpdir(), "hobo-owner-store-"));

const { root: credentialFreeRoot, project: credentialFreeFixtureDir } =
	createRelayCheckout(RELAY_DIR, linkRelayModules);

it("keeps independent relay deployments outside the apps workspace glob", () => {
	expect(credentialFreeFixtureDir).not.toBe(relayFixtureDir);
	for (const project of [relayFixtureDir, credentialFreeFixtureDir]) {
		expect(dirname(project)).not.toBe(dirname(RELAY_DIR));
		expect(existsSync(join(project, "package.json"))).toBe(false);
	}
});
it("isolates Vercel output between relay fixtures and the developer checkout", () => {
	const roots = [RELAY_DIR, relayFixtureDir, credentialFreeFixtureDir].map(
		repositoryRoot,
	);
	expect(roots).not.toContain(undefined);
	expect(roots.slice(1)).toEqual([relayRoot, credentialFreeRoot]);
	expect(new Set(roots).size).toBe(3);
});

const fixture = (name: string) =>
	parseJsonObject(
		readFileSync(
			new URL(
				`../data-models/fixtures/vercel_git_deployment/valid/${name}.json`,
				import.meta.url,
			),
			"utf8",
		),
	);

// A transport no dry run and no refused run may reach.
function unreachable() {
	const sent: string[] = [];
	const fetch: VercelFetch = async (url, init) => {
		sent.push(`${init.method} ${url}`);
		throw new Error("no request may be sent");
	};
	return { fetch, sent };
}

interface Ran {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly envelope: JsonObject;
	readonly data: JsonObject;
	readonly credentialReads: number;
}

async function deploy(
	args: readonly string[],
	options: {
		readonly env?: NodeJS.ProcessEnv;
		readonly fetch?: VercelFetch;
		readonly vercel?: ReturnType<typeof prebuiltVercel>;
		readonly json?: boolean;
		readonly cwd?: string;
		readonly vercelCli?: VercelCliRunner;
		readonly sleep?: (ms: number) => Promise<void>;
		readonly now?: () => number;
		readonly hoboHome?: string;
		readonly probe?: HttpTransport;
		readonly ownerSession?: boolean;
		readonly ownerStore?: string;
	},
): Promise<Ran> {
	const { VERCEL_TOKEN: storeToken, ...env } = options.env ?? {};
	let credentialReads = 0;
	const ownerCredentials: CredentialResolver = {
		async resolve(ref) {
			credentialReads += 1;
			if (ref !== RELAY_DEPLOY_TOKEN_REF || storeToken === undefined)
				throw new OwnerCredentialUnavailable(ref, "not-in-store");
			return { token: storeToken };
		},
	};
	const cli = createHoboCli({
		commands: {
			ci: createCiCommand({
				env,
				...(options.ownerSession === false
					? undefined
					: {
							ownerCredentials: () => ownerCredentials,
							ownerEntries: () => ({
								inspectRelay: async () => ({ missing: [], invalid: [] }),
								...ownerStoreEntries(
									options.ownerStore ??
										(options.cwd === credentialFreeFixtureDir
											? CREDENTIAL_FREE_OWNER_STORE
											: options.cwd === RELAY_DIR
												? EMPTY_OWNER_STORE
												: OWNER_STORE),
								),
							}),
						}),
				vercelFetch:
					options.fetch ?? options.vercel?.fetch ?? unreachable().fetch,
				vercelBuild:
					options.vercel !== undefined
						? fakeVercelBuild(
								options.vercel,
								join(
									options.cwd ?? relayFixtureDir,
									"deploy/secret-store.binding.json",
								),
							).run
						: async () => {
								throw new Error("no build may run");
							},
				vercelCheckout: fixtureCheckout,
				checkoutHead: async () => SHA,
				...(options.vercelCli !== undefined
					? { vercelCli: options.vercelCli }
					: undefined),
				...(options.sleep !== undefined ? { sleep: options.sleep } : undefined),
				...(options.now !== undefined ? { now: options.now } : undefined),
				hoboHome: options.hoboHome ?? freshHome(),
				probeHttp: options.probe ?? healthyRelay().http,
			}),
		},
	});
	const teamOverride = args.includes("--team")
		? []
		: (["--team", TEAM] as const);
	const result = await cli.run([
		"ci",
		"deploy",
		...args,
		...teamOverride,
		"--cwd",
		options.cwd ?? relayFixtureDir,
		...(options.json === false ? [] : ["--json"]),
	]);
	const envelope = options.json === false ? {} : parseJsonObject(result.stdout);
	const data = envelope.data;
	return {
		...result,
		envelope,
		data:
			data !== undefined && !Array.isArray(data) && data !== null
				? parseJsonObject(JSON.stringify(data))
				: {},
		credentialReads,
	};
}

// A HOBO_HOME of its own for each run: the CD journal lives there. Removed
// once the file's tests are done.
const homes: string[] = [];
function freshHome(): string {
	const home = mkdtempSync(join(tmpdir(), "hobo-ci-deploy-"));
	homes.push(home);
	return home;
}
afterAll(() => {
	for (const home of homes) rmSync(home, { recursive: true, force: true });
	rmSync(relayRoot, { recursive: true, force: true });
	rmSync(credentialFreeRoot, { recursive: true, force: true });
	for (const store of [
		OWNER_STORE,
		CREDENTIAL_FREE_OWNER_STORE,
		EMPTY_OWNER_STORE,
	])
		rmSync(store, { recursive: true, force: true });
});

// The relay answering its probes, and the URLs it was asked for. Its
// `/healthz` names the commit its build is of, as the relay's entry does.
function healthyRelay(status = 200, commit: string = SHA) {
	const probed: string[] = [];
	const http: HttpTransport = async (request) => {
		probed.push(request.url);
		return {
			status,
			headers: { "content-type": "application/json" },
			body: request.url.endsWith("/healthz")
				? JSON.stringify({ ok: true, commit })
				: JSON.stringify({ ready: status === 200 }),
		};
	};
	return { http, probed };
}

// A clock that moves only when the command sleeps.
function steppingClock({ atLeastMs = 0 } = {}) {
	let clock = Date.UTC(2026, 10, 12, 12);
	return {
		sleep: async (ms: number) => {
			clock += Math.max(ms, atLeastMs);
		},
		now: () => clock,
	};
}

const ORIGINS = {
	HOBO_CI_RELAY_PREVIEW_URL: "https://relay-preview.example.test",
	HOBO_CI_RELAY_URL: "https://relay.example.test",
};
// deploy/delivery.ts reads its probe origins from the process environment
// when it loads, as it does when the workflow runs the command. Stubbed for
// this file only, and restored after it.
beforeAll(() => {
	for (const [name, value] of Object.entries(ORIGINS)) vi.stubEnv(name, value);
});
afterAll(() => {
	vi.unstubAllEnvs();
});

const RELAY = [
	"--repo",
	"example/hobo",
	"--ref",
	"main",
	"--sha",
	SHA,
	"--project",
	"hobo-ci",
];
const SETTING = ["--set", "HOBO_CI_PUBLIC_URL=https://ci.example.test"];
describe("hobo ci deploy --dry-run (the real relay declaration, no network)", () => {
	it("plans a preview deployment with the token in the owner store but no credential read or request", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy(
			[...RELAY, "--team", TEAM, ...SETTING, "--dry-run"],
			{ fetch, env: { VERCEL_TOKEN: TOKEN } },
		);

		expect(ran.exitCode).toBe(0);
		expect(ran.envelope).toMatchObject({
			ok: true,
			status: "dry-run",
			code: "HOBO_CI_DEPLOY_PLANNED",
		});
		expect(ran.data.plan).toEqual(fixture("relay-preview"));
		expect(ran.data.plan).toMatchObject({
			bindle: "hobo-ci-relay",
			target: "preview",
			scope: TEAM,
		});
		expect(ran.credentialReads).toBe(0);
		expect(sent).toEqual([]);
	});

	it("ignores malformed opt-in probe settings on a dry run that uses neither", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING, "--dry-run"], {
			fetch,
			env: {
				VERCEL_TOKEN: TOKEN,
				HOBO_CI_RELAY_STAGED_PRODUCTION: "not-a-boolean",
				HOBO_CI_RELAY_PREVIEW_PROBE_OIDC: "not-a-boolean",
			},
		});
		expect(ran.exitCode).toBe(0);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_PLANNED",
		});
		expect(sent).toEqual([]);
	});

	it("takes the repository and the project from the Yard, and the settings from the bindings production chooses", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy(
			[
				"--ref",
				"main",
				"--sha",
				SHA,
				"--target",
				"production",
				"--team",
				TEAM,
				"--dry-run",
			],
			{ fetch, json: false },
		);

		expect(ran.exitCode).toBe(0);
		expect(ran.stdout).toContain(
			"placed by Yard hobo-ci-relay (provider vercel, iad1), Camp hobo-ci-relay/production",
		);
		expect(ran.stdout).toContain(
			`to Vercel project hobo-ci, scope ${TEAM}, target production`,
		);
		expect(ran.stdout).toContain("from github Hobo-Labs/HoBo@main");
		expect(ran.stdout).not.toContain("INFISICAL_");
		expect(ran.stdout).toContain(
			"secret-ref.runtime-projection/v1 -> infisical.secrets/v1 via infisical.oidc-auth/v1",
		);
		expect(ran.stdout).toContain(
			"kv.redis-compatible/v1 -> upstash.redis/v1 via vercel.marketplace/v1 (marketplace:upstash/upstash-kv)",
		);
		// The catalog's other cache backends are listed in the record, not chosen.
		expect(ran.stdout).not.toContain("-> aiven.valkey/v1");
		expect(sent).toEqual([]);
	});

	it("stages the production Camp's bindings on the preview node, and names no coordinate", async () => {
		const { fetch } = unreachable();
		const ran = await deploy([...RELAY, "--dry-run"], { fetch });
		expect(ran.exitCode).toBe(0);
		expect(ran.data.plan).toMatchObject({
			target: "preview",
			placement: { camp: "hobo-ci-relay/production" },
		});
		const plan = parseJsonObject(JSON.stringify(ran.data.plan));
		expect(JSON.stringify(plan.settings ?? [])).not.toContain("INFISICAL");
		const bindings = Array.isArray(plan.bindings) ? plan.bindings : [];
		expect(bindings).toContainEqual(
			expect.objectContaining({
				profile: "secret-ref.runtime-projection/v1",
				productId: "infisical.secrets/v1",
				selected: true,
			}),
		);
		expect(ran.data.delivery).toMatchObject({
			node: "preview",
			verifiedBy: "vercel.deployment.ready",
		});
	});

	it("sets no store coordinate as a production setting: they reach the relay only inside a build HoBo makes", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy(
			[...RELAY, "--target", "production", "--dry-run"],
			{ fetch },
		);
		expect(ran.exitCode).toBe(0);
		const plan = isJsonObject(ran.data.plan) ? ran.data.plan : {};
		expect(JSON.stringify(plan)).not.toContain("INFISICAL");
		expect(JSON.stringify(ran.envelope)).not.toContain(
			"00000000-0000-0000-0000-000000000001",
		);
		expect(sent).toEqual([]);
	});

	it("refuses a real deploy when the owner's store session is not established, before any request", async () => {
		const { fetch, sent } = unreachable();
		const cli = createHoboCli({
			commands: { ci: createCiCommand({ vercelFetch: fetch }) },
		});
		const result = await cli.run([
			"ci",
			"deploy",
			...RELAY,
			"--team",
			TEAM,
			"--cwd",
			relayFixtureDir,
			"--json",
		]);
		expect(result.exitCode).toBe(1);
		expect(parseJsonObject(result.stdout)).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_SESSION_REQUIRED",
			message: expect.stringContaining("choose_secret_store"),
		});
		expect(sent).toEqual([]);
	});

	it("refuses a live relay Git preview before reading the deploy token if its production binding is absent", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING], {
			fetch,
			ownerStore: EMPTY_OWNER_STORE,
			env: { VERCEL_TOKEN: TOKEN },
		});
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_SECRET_STORE_NOT_CONNECTED",
		});
		expect(ran.credentialReads).toBe(0);
		expect(sent).toEqual([]);
	});
	it("refuses production when the owner's store holds no relay binding", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, "--target", "production"], {
			fetch,
			ownerStore: EMPTY_OWNER_STORE,
			env: { VERCEL_TOKEN: TOKEN },
		});
		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_SECRET_STORE_NOT_CONNECTED",
		});
		expect(sent).toEqual([]);
	});

	it("plans the committed declaration without requiring owner-provisioned ids for a dry run", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING, "--dry-run"], {
			fetch,
			cwd: RELAY_DIR,
		});
		expect(ran.exitCode).toBe(0);
		expect(ran.envelope).toMatchObject({
			ok: true,
			code: "HOBO_CI_DEPLOY_PLANNED",
		});
		expect(sent).toEqual([]);
	});

	it("refuses before any request when the owner store holds no deploy token, and points at hobo cd up", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING], {
			fetch,
			cwd: credentialFreeFixtureDir,
		});
		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			ok: false,
			status: "authentication-required",
			code: "HOBO_CI_DEPLOY_AUTH_REQUIRED",
			message: expect.stringContaining("hobo cd up"),
		});
		expect(ran.envelope.message).toContain(RELAY_DEPLOY_TOKEN_REF);
		expect(ran.credentialReads).toBe(1);
		expect(sent).toEqual([]);
	});

	it("refuses a store coordinate as a Vercel setting: coordinates never become environment variables", async () => {
		for (const setting of [
			"INFISICAL_PROJECT_ID=00000000-0000-0000-0000-000000000001",
			"INFISICAL_IDENTITY_ID=00000000-0000-0000-0000-000000000002",
		]) {
			const { fetch, sent } = unreachable();
			const ran = await deploy(
				[...RELAY, "--target", "production", "--set", setting, "--dry-run"],
				{ fetch },
			);
			expect(ran.exitCode).toBe(1);
			expect(ran.envelope).toMatchObject({
				code: "HOBO_CI_DEPLOY_SETTING_REFUSED",
			});
			expect(sent).toEqual([]);
		}
	});

	it("plans what the workflow on main runs: production from the Yard, provisioning first", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy(
			[
				"--ref",
				"main",
				"--sha",
				SHA,
				"--target",
				"production",
				"--team",
				TEAM,
				"--provision",
				"--dry-run",
			],
			{ fetch },
		);
		expect(ran.exitCode).toBe(0);
		expect(ran.data.plan).toMatchObject({
			target: "production",
			scope: TEAM,
			placement: { camp: "hobo-ci-relay/production" },
			provisioning: expect.arrayContaining([
				expect.objectContaining({
					args: expect.arrayContaining(["integration", "list"]),
				}),
			]),
			requests: expect.arrayContaining([
				expect.objectContaining({
					method: "POST",
					path: expect.stringContaining("/promote/"),
				}),
			]),
		});
		expect(JSON.stringify(ran.data.plan)).not.toContain("/v13/deployments");
		expect(JSON.stringify(ran.data.plan)).not.toContain("INFISICAL");
		expect(sent).toEqual([]);
	});

	it("lists the Vercel CLI commands --provision would run, with no token among them", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy(
			[...RELAY, "--team", TEAM, "--provision", "--dry-run"],
			{ fetch, json: false, env: { VERCEL_TOKEN: TOKEN } },
		);
		expect(ran.exitCode).toBe(0);
		expect(ran.stdout).toContain(
			"1. vercel integration list hobo-ci --integration upstash --json",
		);
		expect(ran.stdout).toContain(
			"3. vercel integration add upstash/upstash-kv --name hobo-ci-cache --environment production --no-env-pull --non-interactive --json",
		);
		expect(ran.stdout).not.toContain(TOKEN);
		expect(ran.stdout).not.toContain("--token");
		expect(sent).toEqual([]);
	});

	it("names the relay's resources and its secrets, and no secret's value", async () => {
		const { fetch } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING, "--dry-run"], {
			fetch,
			json: false,
			// A token in the environment is not read by a dry run, and not printed.
			env: { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM },
		});

		expect(ran.exitCode).toBe(0);
		expect(ran.stdout).toContain(
			"Dry run: nothing was sent to Vercel, and no deploy token was read.",
		);
		expect(ran.stdout).toContain(
			"Deploy hobo-ci-relay (kv cache, secret config, queue hobo-ci, queue hobo-ci-intake, queue hobo-ci-lease-steps, queue hobo-ci-plan-usage, schedule hobo-ci-repair, api relay)",
		);
		expect(ran.stdout).toContain(
			`to Vercel project hobo-ci, scope ${TEAM}, target preview`,
		);
		expect(ran.stdout).toContain(
			"CRON_SECRET, HOBO_CI_BOOTSTRAP_TOKEN_SHA256,",
		);
		expect(ran.stdout).toContain(`1. GET /v9/projects/hobo-ci?teamId=${TEAM}`);
		expect(ran.stdout).not.toContain("/v13/deployments");
		expect(`${ran.stdout}${ran.stderr}`).not.toContain(TOKEN);
	});

	it.each([
		{ sensitivity: "internal" },
		{ sensitivity: "sensitive" },
		{ sensitivity: "public", sensitive: true },
		{ sensitive: false },
		{ sensitivity: "unknown" },
	])(
		"refuses a Yard input with a nonpublic or invalid Bindle classification",
		async (classification) => {
			const project = freshHome();
			mkdirSync(join(project, "src"));
			mkdirSync(join(project, "deploy"));
			const yard = await loadRelayYard(RELAY_DIR);
			expect(yard).toBeDefined();
			writeFileSync(
				join(project, "deploy", "yard.mjs"),
				`export { default, relayJunction } from ${JSON.stringify(pathToFileURL(join(RELAY_DIR, "deploy", "yard.ts")).href)};`,
			);
			const bindle = new URL(
				"./fixtures/relay-yards/no-yard/src/bindle.ts",
				import.meta.url,
			);
			writeFileSync(
				join(project, "src", "bindle.mjs"),
				[
					`export { default } from ${JSON.stringify(bindle.href)};`,
					`export const schema = ${JSON.stringify({
						kind: "config-schema",
						fields: {
							INFISICAL_PROJECT_ID: {
								kind: "config-field",
								required: true,
								type: "string",
								source: "camp-value",
								...classification,
							},
						},
					})};`,
				].join("\n"),
			);
			const { fetch, sent } = unreachable();
			const ran = await deploy(
				[
					...RELAY,
					"--target",
					"preview",
					"--set",
					"INFISICAL_PROJECT_ID=private-canary",
					"--dry-run",
				],
				{ cwd: project, fetch },
			);
			expect(ran.envelope).toMatchObject({
				ok: false,
				code: "HOBO_CI_DEPLOY_SETTING_REFUSED",
			});
			expect(ran.stdout + ran.stderr).not.toContain("private-canary");
			expect(sent).toEqual([]);
		},
	);

	it.each([
		["a declared secret", "CRON_SECRET=synthetic-cron-value-0123456789abcdef"],
		["the database connection", "DATABASE_URL=synthetic-value-0123"],
		["a secret with a plain-looking name", "HOBO_CI_CONFIG_JSON={}"],
		[
			"a secret-looking name the app never declared",
			"MY_API_TOKEN=synthetic-value-0123",
		],
		["a setting the app does not declare", "LOG_LEVEL=debug"],
		[
			"a credential under a non-secret name",
			"HOBO_CI_PUBLIC_URL=https://user:synthetic-pw@ci.example.test",
		],
		["an Infisical access token", "INFISICAL_TOKEN=synthetic-value-0123"],
		[
			"an Infisical Universal Auth client id",
			"INFISICAL_UNIVERSAL_AUTH_CLIENT_ID=synthetic-value-0123",
		],
		[
			"an Infisical name that is not a coordinate",
			"INFISICAL_API_URL=https://synthetic.example.test",
		],
		["the Upstash token", "UPSTASH_REDIS_REST_TOKEN=synthetic-value-0123"],
		["a Vercel KV URL", "KV_REST_API_URL=https://synthetic.example.test"],
		["the Turso URL", "TURSO_DATABASE_URL=libsql://synthetic.example.test"],
		["a libSQL URL", "LIBSQL_URL=libsql://synthetic.example.test"],
		["the Blob token", "BLOB_READ_WRITE_TOKEN=synthetic-value-0123"],
		["a Valkey URL", "VALKEY_URL=rediss://synthetic.example.test:6379"],
		["a Redis URL", "REDIS_URL=rediss://synthetic.example.test:6379"],
	])(
		"refuses to set %s, and never echoes its value",
		async (_name, setting) => {
			const { fetch, sent } = unreachable();
			const value = setting.slice(setting.indexOf("=") + 1);
			for (const mode of [["--dry-run"], []]) {
				// Production too: its config-service binding's inputs are allowed,
				// and nothing else under the config service's prefix is.
				const ran = await deploy(
					[...RELAY, "--target", "production", "--set", setting, ...mode],
					{ fetch, env: { VERCEL_TOKEN: TOKEN } },
				);

				expect(ran.exitCode).toBe(1);
				expect(ran.envelope).toMatchObject({
					ok: false,
					code: "HOBO_CI_DEPLOY_SETTING_REFUSED",
				});
				if (value.length > 2) expect(ran.stdout).not.toContain(value);
				// A name the app never declared is not echoed either.
				if (/^(?:MY_API_TOKEN|LOG_LEVEL)=/u.test(setting))
					expect(ran.stdout).not.toContain(setting.split("=")[0]);
				expect(ran.stdout).not.toContain(TOKEN);
			}
			expect(sent).toEqual([]);
		},
	);

	it.each([
		[["--repo", "not-a-repo", "--ref", "main"], /--repo <owner\/name>/u],
		[["--repo", "example/hobo", "--project", "hobo-ci"], /--ref/u],
		[["--repo", "example/hobo", "--ref", "main"], /needs --sha <commit>/u],
		[[...RELAY, "--ref", "main branch"], /branch, a tag or a commit sha/u],
		[
			[...RELAY, "--target", "staging"],
			/preview \(the default\) or production/u,
		],
		[[...RELAY, "--team", "my-team"], /canonical team id/u],
		[[...RELAY, "--set", "NOVALUE"], /NAME=value/u],
		[[...RELAY, ...SETTING, ...SETTING], /twice/u],
		[[...RELAY, "--sha", "0123abc"], /40-character lowercase commit sha/u],
		[[...RELAY, "--project", "not a project"], /project name or id/u],
		[
			[...RELAY, "--relay", "https://ci.example.test"],
			/--relay does not apply/u,
		],
		[[...RELAY, "extra"], /no positional arguments/u],
	])("answers a usage error for %j", async (args, message) => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...args, "--dry-run"], { fetch });

		expect(ran.exitCode).toBe(2);
		expect(ran.envelope).toMatchObject({
			ok: false,
			code: "HOBO_CLI_USAGE",
			message: expect.stringMatching(message),
		});
		expect(sent).toEqual([]);
	});

	it("needs a project directory that declares a Bindle", async () => {
		const { fetch } = unreachable();
		const ran = await deploy([...RELAY, "--dry-run"], {
			fetch,
			cwd: fileURLToPath(new URL("../contracts/", import.meta.url)),
		});
		expect(ran.exitCode).toBe(2);
		expect(ran.envelope).toMatchObject({
			message: expect.stringContaining("--cwd apps/relay"),
		});
	});

	it("needs the Bindle's Yard: without one there is no placement and no provider", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, "--dry-run"], {
			fetch,
			cwd: fileURLToPath(
				new URL("./fixtures/relay-yards/no-yard/", import.meta.url),
			),
		});
		expect(ran.exitCode).toBe(2);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CLI_USAGE",
			message: expect.stringContaining("No Yard found here for relay-fixture"),
		});
		expect(sent).toEqual([]);
	});

	it("realizes Vercel Yards only, and says which provider the Yard named", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, "--dry-run"], {
			fetch,
			cwd: fileURLToPath(
				new URL("./fixtures/relay-yards/other-provider/", import.meta.url),
			),
		});
		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_YARD_PROVIDER",
			message: expect.stringContaining("places relay-fixture on netlify"),
		});
		expect(sent).toEqual([]);
	});

	it("keeps its options off the other CI commands", async () => {
		const cli = createHoboCli({
			commands: { ci: createCiCommand({ env: {} }) },
		});
		const result = await cli.run(["ci", "status", "--ref", "main", "--json"]);
		expect(result.exitCode).toBe(2);
		expect(result.stdout).toContain("--ref only applies to hobo ci deploy.");
	});
});

describe("hobo ci deploy (fakes, no network)", () => {
	const env = { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM };

	it("needs the deploy token from the store for a real run, and sends nothing without it", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING], { fetch });

		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_AUTH_REQUIRED",
			status: "authentication-required",
		});
		expect(sent).toEqual([]);
	});

	it("refuses without the owner's store session, points at choose_secret_store, and reads nothing", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING], {
			fetch,
			env,
			ownerSession: false,
		});

		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_SESSION_REQUIRED",
			message: expect.stringContaining("choose_secret_store"),
		});
		expect(ran.credentialReads).toBe(0);
		expect(ran.stdout + ran.stderr).not.toContain(TOKEN);
		expect(sent).toEqual([]);
	});

	it("never takes the deploy token from the environment or a CI job's OIDC request", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, ...SETTING], {
			fetch,
			env: {
				VERCEL_TEAM_ID: TEAM,
				ACTIONS_ID_TOKEN_REQUEST_URL:
					"https://token.actions.example.test/token?api-version=2.0",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request-token",
				HOBO_CD_VERCEL_TOKEN: TOKEN,
			},
		});

		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_AUTH_REQUIRED",
			status: "authentication-required",
		});
		expect(ran.stdout + ran.stderr).not.toContain(TOKEN);
		expect(sent).toEqual([]);
	});

	it("keeps the token out of a refusal that echoes it, and out of a transport failure", async () => {
		const echoing: VercelFetch = async () => ({
			ok: false,
			status: 403,
			async text() {
				return JSON.stringify({
					error: { code: "forbidden", message: `no: Bearer ${TOKEN}` },
				});
			},
			async json() {
				return {};
			},
		});
		const throwing: VercelFetch = async (_url, init) => {
			throw new Error(`refused ${init.headers.Authorization}`);
		};
		for (const [fetch, code] of [
			[echoing, "HOBO_CI_DEPLOY_VERCEL_REFUSED"],
			[throwing, "HOBO_CI_DEPLOY_NO_ANSWER"],
		] as const) {
			for (const json of [true, false]) {
				const ran = await deploy([...RELAY, ...SETTING], { fetch, env, json });
				expect(ran.exitCode).toBe(1);
				if (json) expect(ran.envelope).toMatchObject({ ok: false, code });
				expect(`${ran.stdout}${ran.stderr}`).not.toContain(TOKEN);
			}
		}
	});
});

// A Vercel CLI whose `integration list` answers come from `listed` (project,
// then team) and which records every command it is given.
function fakeVercelCli(listed: { project: string; team: string }) {
	const commands: string[] = [];
	const run: VercelCliRunner = async (args) => {
		commands.push(args.join(" "));
		if (args[0] === "integration" && args[1] === "list")
			return {
				code: 0,
				stdout: args.includes("--all") ? listed.team : listed.project,
			};
		return { code: 0, stdout: "{}" };
	};
	return { run, commands };
}

describe("hobo ci deploy --provision and --wait (fakes, no network)", () => {
	const env = { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM, ...ORIGINS };

	it("provisions the Marketplace cache the Camp chooses when the team has none, then deploys and waits for READY", async () => {
		const vercel = prebuiltVercel({ states: ["BUILDING", "READY"] });
		const cli = fakeVercelCli({ project: "[]", team: "[]" });
		const ran = await deploy([...RELAY, "--provision", "--wait"], {
			vercel,
			env,
			vercelCli: cli.run,
			...steppingClock(),
		});

		expect(ran.exitCode).toBe(0);
		expect(cli.commands).toEqual([
			"integration list hobo-ci --integration upstash --json",
			"integration list --all --integration upstash --json",
			"integration add upstash/upstash-kv --name hobo-ci-cache --environment production --no-env-pull --non-interactive --json",
		]);
		expect(vercel.state.deployments).toHaveLength(1);
		expect(
			vercel.state.sent.filter(
				(sent) => sent === "GET /v13/deployments/dpl_staged",
			).length,
		).toBeGreaterThan(1);
		expect(ran.data.outputs).toMatchObject({
			provisioned: "upstash/upstash-kv:hobo-ci-cache=created",
			readyState: "READY",
			camp: "hobo-ci-relay/production",
		});
		expect(ran.data.delivery).toMatchObject({
			pipeline: "hobo-ci-relay",
			node: "preview",
			campId: "hobo-ci-relay/hobo-ci-relay/preview",
			state: "PROMOTED",
		});
		expect(`${ran.stdout}${ran.stderr}`).not.toContain(TOKEN);
	});

	it("leaves a same-named resource of the team unconnected, and uses one the project has", async () => {
		const resource = JSON.stringify([{ name: "hobo-ci-cache" }]);
		const foreign = fakeVercelCli({ project: "[]", team: resource });
		const first = await deploy([...RELAY, "--provision"], {
			vercel: prebuiltVercel(),
			env,
			vercelCli: foreign.run,
		});
		expect(first.data.outputs).toMatchObject({
			provisioned: "upstash/upstash-kv:hobo-ci-cache=failed",
		});
		expect(foreign.commands).toEqual([
			"integration list hobo-ci --integration upstash --json",
			"integration list --all --integration upstash --json",
		]);
		const [refused] = await provisionRelayAttachments({
			attachments: [
				{
					profile: "kv.redis-compatible/v1",
					integration: "upstash/upstash-kv",
					resource: "hobo-ci-cache",
				},
			],
			project: "hobo-ci",
			target: "production",
			run: foreign.run,
		});
		expect(refused?.reason).toContain(
			"vercel integration resource connect hobo-ci-cache hobo-ci",
		);

		const present = fakeVercelCli({ project: resource, team: resource });
		const again = await deploy([...RELAY, "--provision"], {
			vercel: prebuiltVercel(),
			env,
			vercelCli: present.run,
		});
		expect(again.data.outputs).toMatchObject({
			provisioned: "upstash/upstash-kv:hobo-ci-cache=present",
		});
		expect(present.commands).toHaveLength(1);
	});

	it("reports a provisioning it could not do and deploys anyway", async () => {
		const refusing: VercelCliRunner = async (args) =>
			args[1] === "add" ? { code: 1, stdout: "" } : { code: 0, stdout: "[]" };
		const ran = await deploy([...RELAY, "--provision"], {
			vercel: prebuiltVercel(),
			env,
			vercelCli: refusing,
		});
		expect(ran.exitCode).toBe(0);
		expect(ran.data.outputs).toMatchObject({
			provisioned: "upstash/upstash-kv:hobo-ci-cache=failed",
		});
	});

	it("fails when the deployment ends in ERROR", async () => {
		const ran = await deploy([...RELAY, "--wait"], {
			vercel: prebuiltVercel({ states: ["BUILDING", "ERROR"] }),
			env,
			...steppingClock(),
		});
		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			ok: false,
			code: "HOBO_CI_DEPLOY_NOT_READY",
			data: { outputs: { readyState: "ERROR" } },
		});
	});

	it("stops waiting after its limit, and says the state it last saw", async () => {
		const ran = await deploy([...RELAY, "--wait"], {
			vercel: prebuiltVercel({ states: ["BUILDING"] }),
			env,
			...steppingClock({ atLeastMs: 60_000 }),
		});
		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_NOT_READY",
			data: {
				outputs: {
					readyState: expect.stringMatching(/^BUILDING after \d+ minutes$/),
				},
				delivery: { state: "ROLLING_OUT" },
			},
		});
	});

	it("refuses a --deadline that is not an ISO-8601 time with a zone", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy(
			[...RELAY, "--wait", "--deadline", "in 5 minutes"],
			{
				fetch,
				env,
			},
		);
		expect(ran.exitCode).toBe(2);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CLI_USAGE",
			message: expect.stringContaining("--deadline takes an ISO-8601 time"),
		});
		expect(sent).toEqual([]);
	});

	it("stops waiting at --deadline, before its 20-minute limit", async () => {
		const vercel = prebuiltVercel({ states: ["BUILDING"] });
		const ran = await deploy(
			[...RELAY, "--wait", "--deadline", "2026-11-12T12:00:30Z"],
			{
				vercel,
				env,
				...steppingClock(),
			},
		);
		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_NOT_READY",
			data: {
				outputs: {
					readyState: expect.stringMatching(/^BUILDING after \d+ minutes$/u),
				},
			},
		});
		const reads = vercel.state.sent.filter((line) =>
			line.startsWith("GET "),
		).length;
		expect(reads).toBeLessThan(10);
	});
});

async function relayDeliveryRecords() {
	const loaded = await loadDeliveryFile(RELAY_DELIVERY_FILE, {
		cwd: RELAY_DIR,
	});
	if (!loaded.ok) throw new Error(loaded.message);
	return loaded.value;
}

describe("deployment-record preview verification", () => {
	it("refuses a preview node without verification", async () => {
		const records = await relayDeliveryRecords();
		const withoutVerification = {
			...records,
			pipelines: records.pipelines.map((pipeline) => ({
				...pipeline,
				nodes: pipeline.nodes.map((node) =>
					node.name === "preview" ? { ...node, verification: undefined } : node,
				),
			})),
		};
		expect(() => recordVerifiedPreviewRecords(withoutVerification)).toThrow(
			/preview has no verification/u,
		);
	});

	it("refuses when no preview verification node exists", async () => {
		const records = await relayDeliveryRecords();
		const withoutPreview = {
			...records,
			pipelines: records.pipelines.map((pipeline) => ({
				...pipeline,
				nodes: pipeline.nodes.filter((node) => node.name !== "preview"),
			})),
		};
		expect(() => recordVerifiedPreviewRecords(withoutPreview)).toThrow(
			/no preview verification node was updated/u,
		);
	});
});

describe("hobo ci deploy through @hobo/cd-core: preview, then production (fakes, no network)", () => {
	const env = { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM, ...ORIGINS };

	it("refuses --wait before anything is sent when the target's probe origin is not set to an https origin", async () => {
		const { fetch, sent } = unreachable();
		const production = await deploy(
			[...RELAY, "--target", "production", "--wait"],
			{
				fetch,
				env: { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM },
				...steppingClock(),
			},
		);
		expect(production.exitCode).toBe(1);
		expect(production.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_VERIFY_ORIGIN_UNSET",
			message: expect.stringContaining("HOBO_CI_RELAY_URL"),
		});
		const preview = await deploy([...RELAY, "--wait"], {
			fetch,
			env: {
				VERCEL_TOKEN: TOKEN,
				VERCEL_TEAM_ID: TEAM,
				HOBO_CI_RELAY_PREVIEW_URL: "http://relay-preview.example.test",
			},
		});
		expect(preview.exitCode).toBe(1);
		expect(preview.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_VERIFY_ORIGIN_UNSET",
		});
		expect(sent).toEqual([]);
	});

	it("ignores a malformed staged-production setting when staged production is not used", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, "--target", "production", "--wait"], {
			fetch,
			env: {
				VERCEL_TOKEN: TOKEN,
				VERCEL_TEAM_ID: TEAM,
				...ORIGINS,
				HOBO_CI_RELAY_STAGED_PRODUCTION: "false",
			},
		});
		expect(ran.envelope).not.toMatchObject({
			message: expect.stringContaining(
				"HOBO_CI_RELAY_STAGED_PRODUCTION accepts only true or false",
			),
		});
		expect(sent).toEqual([]);
	});

	it("refuses a malformed staged-production setting on the staged production path", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, "--target", "production", "--wait"], {
			fetch,
			env: {
				VERCEL_TOKEN: TOKEN,
				VERCEL_TEAM_ID: TEAM,
				...ORIGINS,
				HOBO_CI_RELAY_STAGED_PRODUCTION: "not-a-boolean",
			},
		});
		expect(ran.exitCode).toBe(2);
		expect(ran.envelope).toMatchObject({
			message: expect.stringContaining(
				"HOBO_CI_RELAY_STAGED_PRODUCTION accepts only true or false",
			),
		});
		expect(sent).toEqual([]);
	});

	it("refuses a malformed preview-OIDC setting only on the protected preview path", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, "--wait"], {
			fetch,
			env: {
				VERCEL_TOKEN: TOKEN,
				VERCEL_TEAM_ID: TEAM,
				HOBO_CI_RELAY_PREVIEW_URL: "https://relay-preview.example.test",
				HOBO_CI_RELAY_PREVIEW_PROBE_OIDC: "not-a-boolean",
			},
		});
		expect(ran.exitCode).toBe(2);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CLI_USAGE",
			message: expect.stringContaining(
				"HOBO_CI_RELAY_PREVIEW_PROBE_OIDC accepts only true or false",
			),
		});
		expect(sent).toEqual([]);
	});

	it("verifies preview by the deployment record when no preview origin is set, probing nothing", async () => {
		const probed: string[] = [];
		const http: HttpTransport = async (request) => {
			probed.push(request.url);
			return { status: 200, headers: {}, body: '{"ok":true}' };
		};
		const ran = await deploy([...RELAY, "--wait"], {
			vercel: prebuiltVercel(),
			env: { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM },
			hoboHome: freshHome(),
			probe: http,
			...steppingClock(),
		});
		expect(ran.exitCode).toBe(0);
		expect(ran.data.delivery).toMatchObject({
			node: "preview",
			state: "PROMOTED",
		});
		expect(probed).toEqual([]);
	});

	it.each([
		["commit", { commit: "f".repeat(40) }],
		["project", { project: "another-project", projectId: null }],
		[
			"canonical project id, though the display name matches",
			{ projectId: "prj_another" },
		],
		["environment", { target: "preview" }],
	])(
		"does not qualify a READY preview with the wrong %s",
		async (_field, record) => {
			const ran = await deploy([...RELAY, "--wait"], {
				vercel: prebuiltVercel({ record }),
				env: { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM },
				hoboHome: freshHome(),
				...steppingClock(),
			});
			expect(ran.exitCode).toBe(1);
			expect(ran.envelope).toMatchObject({
				code: "HOBO_CI_DEPLOY_VERIFICATION_FAILED",
			});
			expect(ran.data.delivery).toMatchObject({ state: "FAILED" });
		},
	);

	it("qualifies a READY preview bound to the intended canonical project id", async () => {
		const ran = await deploy([...RELAY, "--project", "prj_relay", "--wait"], {
			vercel: prebuiltVercel(),
			env: { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM },
			hoboHome: freshHome(),
			...steppingClock(),
		});
		expect(ran.exitCode).toBe(0);
		expect(ran.data.delivery).toMatchObject({
			node: "preview",
			state: "PROMOTED",
		});
	});

	it.each([
		["unauthorized (401)", 401],
		["refused (403)", 403],
		["absent (404)", 404],
	])(
		"fails preview verification when the deployment read is %s, instead of looping on UNKNOWN",
		async (_what, status) => {
			const ran = await deploy([...RELAY, "--wait"], {
				vercel: prebuiltVercel({ record: { readRefusal: status } }),
				env: { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM },
				hoboHome: freshHome(),
				...steppingClock(),
			});
			expect(ran.exitCode).toBe(1);
			expect(ran.envelope).toMatchObject({
				ok: false,
				code: "HOBO_CI_DEPLOY_VERIFICATION_FAILED",
				message: expect.stringContaining(`HTTP ${status}`),
			});
			expect(ran.data.delivery).not.toMatchObject({ state: "PROMOTED" });
		},
	);

	it("retries a deployment read that got no answer or a retryable status, and still qualifies", async () => {
		const vercel = prebuiltVercel();
		let reads = 0;
		const fetch: VercelFetch = async (url, init) => {
			if (
				init.method === "GET" &&
				url.includes("/v13/deployments/dpl_staged")
			) {
				reads += 1;
				if (reads === 1)
					return {
						ok: false,
						status: 503,
						async text() {
							return JSON.stringify({
								error: { code: "internal", message: "try later" },
							});
						},
						async json() {
							return {};
						},
					};
				if (reads === 2) throw new Error("socket hang up");
			}
			return vercel.fetch(url, init);
		};
		const ran = await deploy([...RELAY, "--wait"], {
			fetch,
			vercel,
			env: { VERCEL_TOKEN: TOKEN, VERCEL_TEAM_ID: TEAM },
			hoboHome: freshHome(),
			...steppingClock(),
		});
		expect(ran.exitCode).toBe(0);
		expect(ran.data.delivery).toMatchObject({
			node: "preview",
			state: "PROMOTED",
		});
	});

	it("refuses production before any request when preview has not qualified the commit", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy([...RELAY, "--target", "production", "--wait"], {
			fetch,
			env,
			...steppingClock(),
		});
		expect(ran.exitCode).toBe(1);
		expect(ran.envelope).toMatchObject({
			code: "HOBO_CI_DEPLOY_NOT_QUALIFIED",
			message: expect.stringContaining("Run hobo ci deploy --target preview"),
		});
		expect(sent).toEqual([]);
	});

	it("without --wait returns once the deployment exists, unverified and unqualified", async () => {
		const ran = await deploy([...RELAY], {
			vercel: prebuiltVercel(),
			env,
		});
		expect(ran.exitCode).toBe(0);
		expect(ran.data.delivery).toMatchObject({ node: "preview" });
		expect(ran.data.delivery).not.toMatchObject({ state: "PROMOTED" });
		expect(ran.envelope.message).toEqual(
			expect.stringContaining("not yet verified"),
		);
	});
});

describe("hobo ci deploy --dry-run names its delivery through @hobo/cd-core", () => {
	it("says which pipeline node and Camp the build is promoted to, and what verifies it", async () => {
		const { fetch, sent } = unreachable();
		const ran = await deploy(
			[...RELAY, "--target", "production", "--dry-run"],
			{ fetch },
		);
		expect(ran.exitCode).toBe(0);
		expect(ran.data.delivery).toEqual({
			pipeline: "hobo-ci-relay",
			node: "production",
			campId: "hobo-ci-relay/hobo-ci-relay/production",
			verifiedBy: "HOBO_CI_RELAY_URL",
		});
		expect(ran.envelope.message).toEqual(
			expect.stringContaining(
				"only if preview qualified the same build (the same commit)",
			),
		);
		expect(sent).toEqual([]);
	});
});

it("delivers preview through three approved host ports without reading an owner token", async () => {
	const { withProviderHost } = await import("../src/mcp-provider-host.js");
	const { ownerSecretStoreBindingStore } = await import(
		"../src/ci-secret-store.js"
	);
	const { createVercelClient } = await import(
		"@hobo/cloud-vercel/deployment-client"
	);
	const vercel = prebuiltVercel();
	const client = createVercelClient({
		token: TOKEN,
		teamId: TEAM,
		fetch: vercel.fetch,
	});
	const choices = ["vault", "allow", "repo", "allow", "hosting", "allow"];
	const check = vi.fn(async () => true);
	const ran = await withProviderHost(
		{
			projectDir: relayFixtureDir,
			discover: async (target) => {
				const probe = async () => ({
					...target,
					account: "owner",
					revision: "one",
					team: TEAM,
					projectId: "prj_relay",
				});
				return [
					{
						kind: "store",
						name: "vault",
						source: "mcp",
						probe,
						bind: async () => ({
							kind: "store",
							store: ownerSecretStoreBindingStore({
								...ownerStoreEntries(OWNER_STORE),
								inspectRelay: async () => ({ missing: [], invalid: [] }),
							}),
						}),
					},
					{
						kind: "github",
						name: "repo",
						source: "mcp",
						probe,
						bind: async () => ({ kind: "github", check }),
					},
					{
						kind: "deployment",
						name: "hosting",
						source: "mcp",
						probe,
						bind: async () => ({
							kind: "deployment",
							provider: "vercel",
							client,
							build: fakeVercelBuild(
								vercel,
								join(relayFixtureDir, "deploy/secret-store.binding.json"),
							).run,
							provision: async () => {
								throw Error("unexpected provision");
							},
						}),
					},
				];
			},
		},
		async () => ({
			action: "accept",
			content: { choice: choices.shift() ?? "" },
		}),
		undefined,
		() =>
			deploy(["--ref", "main", "--sha", SHA, "--wait"], {
				ownerSession: false,
				...steppingClock(),
			}),
	);
	expect(ran.exitCode, ran.stdout).toBe(0);
	expect(ran.data.delivery).toMatchObject({
		node: "preview",
		state: "PROMOTED",
	});
	expect(ran.credentialReads).toBe(0);
	expect(check).toHaveBeenCalled();
	expect(choices).toEqual([]);
	expect(ran.stdout).not.toContain(TOKEN);
});

describe("relay provider prompts", () => {
	it.each(["other project", "no registrations"])(
		"preserves native repository overrides for %s",
		async (scope) => {
			const { withProviderHost } = await import("../src/mcp-provider-host.js");
			const { relayProviders } = await import("../src/mcp-relay-providers.js");
			const discover = vi.fn(async () => []);
			const request = vi.fn(async () => undefined);
			const projectDir =
				scope === "other project" ? OWNER_STORE : relayFixtureDir;
			const result = await withProviderHost(
				{ projectDir, discover },
				request,
				undefined,
				() =>
					relayProviders(relayFixtureDir, "preview", {
						repository: "example/hobo",
						revisionId: SHA,
					}),
			);
			expect(result).toEqual({});
			if (scope === "other project") expect(discover).not.toHaveBeenCalled();
			expect(request).not.toHaveBeenCalled();
		},
	);

	it("refuses a conflicting Yard override before inspecting any offered connection", async () => {
		const { withProviderHost } = await import("../src/mcp-provider-host.js");
		const { relayProviders } = await import("../src/mcp-relay-providers.js");
		const request = vi.fn(async () => undefined);
		const probe = vi.fn(async () => undefined);
		const result = await withProviderHost(
			{
				projectDir: relayFixtureDir,
				discover: async () => [
					{
						kind: "github",
						name: "repo",
						source: "mcp",
						probe,
						bind: async () => {
							throw Error("No connection selected");
						},
					},
				],
			},
			request,
			undefined,
			() =>
				relayProviders(relayFixtureDir, "preview", {
					repository: "example/hobo",
					revisionId: SHA,
				}),
		);
		expect(result).toMatchObject({ code: "HOBO_PROVIDER_TARGET_MISMATCH" });
		expect(request).not.toHaveBeenCalled();
		expect(probe).not.toHaveBeenCalled();
	});

	it("rejects production without --wait before discovering connections", async () => {
		const { withProviderHost } = await import("../src/mcp-provider-host.js");
		const discover = vi.fn(async () => []);
		const ran = await withProviderHost(
			{ projectDir: relayFixtureDir, discover },
			async () => undefined,
			undefined,
			() =>
				deploy(["--ref", "main", "--sha", SHA, "--target", "production"], {}),
		);
		expect(ran.stdout).toContain("--wait");
		expect(discover).not.toHaveBeenCalled();
	});

	it("names production traffic promotion before approval", async () => {
		const { withProviderHost } = await import("../src/mcp-provider-host.js");
		const messages: string[] = [];
		const ran = await withProviderHost(
			{
				projectDir: relayFixtureDir,
				discover: async (target) => [
					{
						kind: "github",
						name: "repo",
						source: "mcp",
						probe: async () => ({
							...target,
							account: "owner",
							revision: "one",
							team: TEAM,
							projectId: "prj_relay",
						}),
						bind: async () => {
							throw Error("No approval");
						},
					},
				],
			},
			async (_, params) => {
				messages.push(String(params.message));
				return {
					action: "accept",
					content: { choice: messages.length === 1 ? "repo" : "cancel" },
				};
			},
			undefined,
			() =>
				deploy(
					["--ref", "main", "--sha", SHA, "--target", "production", "--wait"],
					{},
				),
		);
		expect(ran.envelope.code).toBe("HOBO_PROVIDER_DECLINED");
		expect(messages[1]).toContain("production traffic");
		expect(messages[1]).not.toMatch(/update production settings/iu);
	});
});
