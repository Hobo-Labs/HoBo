/**
 * `hobo ci secret-store plan|provision`, then `hobo claim open|finalize`, then
 * `hobo ci deploy` reading the committed binding — the whole claim-driven
 * path for the relay's config/secret store, against a local Infisical
 * stand-in. No provider is contacted, and no claim link, password or token
 * appears in any result, file or event this test can see.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deploymentIdFor } from "@hobo/commands";
import { collectStream } from "@hobo/control-plane";
import { repoPath } from "@hobo/repo-root";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import {
	type StubInfisical,
	startStubInfisical,
} from "@hobo/secrets-claim-adapters/testing/stub-infisical";
import { InfisicalError } from "@hobo/secrets-infisical";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	loadSecretStoreBinding,
	ownerSecretStoreBindingStore,
	runCiSecretStore,
	SECRET_STORE_SESSION_REQUIRED,
	secretStoreOwnershipVerifier,
} from "../src/ci-secret-store.js";
import { runClaimCeremony } from "../src/claim-ceremony.js";
import {
	applyClaimCommand,
	claimStreamFor,
	rebuildClaimState,
} from "../src/claim-plane.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";
import { createDefaultYardRuntime } from "../src/platform/compose.js";
import {
	keepInOwnerStore,
	OWNER_STORE_BINDING,
	ownerStoreStandIn,
} from "./support/owner-store-stand-in.js";

const PASSWORD_PATTERN = /password=/u;
const NOW = Date.parse("2026-11-12T10:00:00.000Z");
const stores: RuntimeLocalEventStore[] = [];
const dirs: string[] = [];
let stub: StubInfisical;

beforeEach(async () => {
	stub = await startStubInfisical();
});
afterEach(async () => {
	await stub.close();
	for (const store of stores) store.close();
	stores.length = 0;
	for (const dir of dirs) await rm(dir, { recursive: true, force: true });
	dirs.length = 0;
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

const LAYOUT = {
	team: "team_fixture",
	"vercel-team-slug": "hobo-team",
	"vercel-project-id": "prj_fixture",
	repo: "Hobo-Labs/HoBo",
};

/**
 * GitHub's REST API for the relay repository (the pact's shapes in
 * @hobo/secret-store-claim); every other request goes to the local stand-in.
 */
const withGithub: typeof fetch = async (request, init) => {
	const url = new URL(String(request));
	if (url.host !== "api.github.com") return fetch(request, init);
	if (url.pathname === "/repos/Hobo-Labs/HoBo")
		return Response.json({
			id: 1274791462,
			name: "HoBo",
			owner: { login: "Hobo-Labs", id: 344805935 },
		});
	if (url.pathname === "/repos/Hobo-Labs/HoBo/actions/oidc/customization/sub")
		return Response.json({
			use_default: true,
			use_immutable_subject: true,
			sub_claim_prefix: "repo:Hobo-Labs@344805935/HoBo@1274791462",
		});
	return Response.json({ message: "Not Found" }, { status: 404 });
};

describe("hobo ci secret-store plan", () => {
	it("routes to Infisical Cloud with OIDC Auth by default, with no token, and names the dashboard steps", async () => {
		const cwd = await tempDir("hobo-secret-store-");
		const result = await runCiSecretStore({
			subcommand: "plan",
			cwd,
			values: {},
			env: {},
			now: () => NOW,
		});
		expect(result.ok).toBe(true);
		// SAFETY: a successful plan's data is the shape runCiSecretStore builds.
		const data = result.data as {
			selection: { selected: string };
			claimSteps: string[];
			offers: { kind: string; runtimeAuth: string }[];
		};
		expect(data.selection.selected).toBe("infisical-cloud-attach");
		expect(data.claimSteps.join("\n")).toContain(
			"hobo ci secret-store connect",
		);
		expect(
			data.offers
				.filter((offer) => offer.runtimeAuth === "stored-token")
				.map((offer) => offer.kind),
		).toEqual(["1password-attach", "bitwarden-attach"]);
		expect(stub.bodies).toHaveLength(0);
	});

	it("routes to the self-hosted store when Infisical Cloud is ruled out, and names the claim steps", async () => {
		const cwd = await tempDir("hobo-secret-store-");
		const result = await runCiSecretStore({
			subcommand: "plan",
			cwd,
			values: { "fleet-host": stub.url },
			env: {},
			now: () => NOW,
		});
		expect(result.ok).toBe(true);
		// SAFETY: a successful plan's data is the shape runCiSecretStore builds.
		const data = result.data as {
			selection: {
				selected: string;
				skipped: { kind: string; reason: string }[];
			};
			claimSteps: string[];
		};
		expect(data.selection.selected).toBe("infisical-self-hosted");
		expect(data.selection.skipped.map((skip) => skip.reason)).toEqual([
			"the owner chose a self-hosted Infisical (--fleet-host)",
		]);
		expect(data.claimSteps.join("\n")).toContain(
			"hobo claim open secret-store",
		);
		// A plan contacts nothing.
		expect(stub.bodies).toHaveLength(0);
	});
});

describe("provision → claim open → claim finalize → deploy inputs", () => {
	it("hands the owner the store by claim, and the deploy reads its coordinates", async () => {
		const runtime = createDefaultYardRuntime();
		// SAFETY: the default Yard runtime's store is the runtime-local SQLite one.
		stores.push(runtime.store as RuntimeLocalEventStore);
		const cwd = await tempDir("hobo-secret-store-");
		const home = await tempDir("hobo-secret-store-home-");
		const deploymentRef = deploymentIdFor(cwd);

		const provisioned = await runCiSecretStore({
			subcommand: "provision",
			cwd,
			values: {
				...LAYOUT,
				"fleet-host": stub.url,
				"owner-email": "owner@hobo.invalid",
				home,
			},
			env: {},
			runtime,
			now: () => NOW,
			allowLoopback: true,
			fetch: withGithub,
			bindingStore: ownerStoreStandIn(cwd),
			credentials: {
				async resolve(ref) {
					if (ref !== "github-app://Hobo-Labs/HoBo")
						throw new Error(`no installation for ${ref}`);
					return { token: "synthetic-installation-token" };
				},
			},
		});
		expect(provisioned.ok).toBe(true);
		// The deploy identity trusts the subject GitHub issues for the
		// repository, with its ids pinned: never the legacy repo:owner/name.
		expect(
			stub.identities.find((identity) => identity.name === "hobo-ci-deploy")
				?.oidc,
		).toMatchObject({
			boundSubject:
				"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:hobo-ci-app-credentials",
			boundClaims: {
				repository_id: "1274791462",
				repository_owner_id: "344805935",
				environment: "hobo-ci-app-credentials",
				job_workflow_ref:
					"Hobo-Labs/HoBo/.github/workflows/relay-deploy.yml@refs/heads/main",
			},
		});
		expect(provisioned.status).toBe("claim_pending");
		expect(JSON.stringify(provisioned)).not.toMatch(PASSWORD_PATTERN);
		expect(JSON.stringify(provisioned)).not.toContain("stub-admin-token");

		const file = path.join(cwd, OWNER_STORE_BINDING);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(path.join(cwd, "deploy"))).toBe(false);
		const text = readFileSync(file, "utf8");
		expect(text).not.toMatch(PASSWORD_PATTERN);
		expect(text).not.toContain("stub-admin-token");
		const stored = JSON.parse(text);
		for (const coordinate of [stored.projectId, stored.relayIdentityId])
			expect(JSON.stringify(provisioned)).not.toContain(coordinate);
		await expect(
			loadSecretStoreBinding(ownerStoreStandIn(cwd)),
		).rejects.toThrow(/not valid/u);

		// Nothing secret reached the durable claim journal.
		const journal = JSON.stringify(
			await collectStream(runtime.store, claimStreamFor(deploymentRef)),
		);
		expect(journal).not.toMatch(PASSWORD_PATTERN);
		expect(journal).not.toContain("stub-admin-token");

		const ceremony = (
			subcommand: "open" | "finalize",
			env: Readonly<Record<string, string>> = {},
		) =>
			runClaimCeremony({
				subcommand,
				args: ["secret-store"],
				flags: { home },
				// SAFETY: the ceremony reads cwd and projectDir only, as claim-ceremony-verbs.test.ts does.
				context: { cwd, projectDir: cwd, identity: null, clients: {} } as never,
				deps: {
					runtime,
					env,
					now: () => NOW + 60_000,
					verifyOwnership: secretStoreOwnershipVerifier({ env: {} }),
				},
			});
		expect(
			await ceremony("open", { HOBO_TENANT: "another-tenant" }),
		).toMatchObject({
			ok: false,
			message: expect.stringMatching(/not redeemable/u),
		});
		// SAFETY: a successful open returns the redeemed action as data.actionUrl.
		const opened = (await ceremony("open")) as { data: { actionUrl: string } };
		const signIn = new URL(opened.data.actionUrl);
		expect(signIn.origin).toBe(stub.url);
		expect(signIn.hash).toMatch(PASSWORD_PATTERN);

		const finalized = await ceremony("finalize");
		expect(finalized).toMatchObject({ ok: true, code: "HOBO_CLAIM_FINALIZED" });
		expect(
			stub.identities.some(
				(identity) => identity.name === "Instance Admin Identity",
			),
		).toBe(false);
	});

	it("provisions nothing in a project whose trial has ended", async () => {
		const runtime = createDefaultYardRuntime();
		stores.push(runtime.store as RuntimeLocalEventStore);
		const cwd = await tempDir("hobo-secret-store-");
		const home = await tempDir("hobo-secret-store-home-");
		const deploymentRef = deploymentIdFor(cwd);
		const fence = `${deploymentRef}:0`;
		await applyClaimCommand(
			runtime,
			await rebuildClaimState(runtime, deploymentRef, fence),
			{
				kind: "ReserveGuestLease",
				lease: {
					schemaVersion: "hobo.guest-lease/v1",
					id: "lease-1",
					subjectRef: deploymentRef,
					bootstrapStrategyRef: "bootstrap.neon.claimable/v1",
					bootstrapClass: "sponsor",
					createdAt: NOW - 2,
					expiresAt: NOW - 1,
					renewable: false,
					renewalCount: 0,
					costCapRef: "cost-cap://sponsor/trials",
					cleanupPolicy: "delete",
					status: "active",
					fencingToken: fence,
				},
			},
		);
		const requests = stub.bodies.length;
		expect(
			await runCiSecretStore({
				subcommand: "provision",
				cwd,
				values: {
					...LAYOUT,
					"fleet-host": stub.url,
					"owner-email": "owner@hobo.invalid",
					home,
				},
				env: {},
				runtime,
				now: () => NOW,
				allowLoopback: true,
				fetch: withGithub,
				bindingStore: ownerStoreStandIn(cwd),
			}),
		).toMatchObject({ ok: false, code: "CLAIM_EXPIRED" });
		expect(stub.bodies).toHaveLength(requests);
	});

	it("reads the binding from the owner's store only, and fails closed without the owner's session", async () => {
		const cwd = await tempDir("hobo-secret-store-");
		const fixture = repoPath(
			import.meta.url,
			"packages/internal/providers/secrets/claim-adapters/data-models/fixtures/valid/self-hosted-infisical-binding.json",
		);
		await mkdir(path.join(cwd, "deploy"), { recursive: true });
		await writeFile(
			path.join(cwd, "deploy", "secret-store.binding.json"),
			readFileSync(fixture, "utf8"),
		);
		await expect(loadSecretStoreBinding(undefined)).rejects.toMatchObject({
			code: SECRET_STORE_SESSION_REQUIRED,
			message: expect.stringContaining("choose_secret_store"),
		});
		await expect(
			loadSecretStoreBinding(ownerStoreStandIn(cwd)),
		).resolves.toBeUndefined();
		keepInOwnerStore(cwd, readFileSync(fixture, "utf8"));
		const binding = await loadSecretStoreBinding(ownerStoreStandIn(cwd));
		expect(binding).toMatchObject({
			endpoint: "https://secrets.hobo-fleet.example",
			relayIdentityId: "relay-identity",
			projectId: "proj-1",
		});
	});

	it("maps a missing owner session to the session-required refusal", async () => {
		const store = ownerSecretStoreBindingStore({
			read: async (name) => {
				throw new OwnerCredentialUnavailable(`owner://${name}`, "no-session");
			},
			write: async (name) => {
				throw new OwnerCredentialUnavailable(`owner://${name}`, "no-session");
			},
		});
		await expect(store.read()).rejects.toMatchObject({
			code: SECRET_STORE_SESSION_REQUIRED,
		});
		await expect(store.write("{}")).rejects.toMatchObject({
			code: SECRET_STORE_SESSION_REQUIRED,
		});
	});
});

describe("hobo ci secret-store provision", () => {
	async function provision(
		values: Parameters<typeof runCiSecretStore>[0]["values"],
		options: Partial<Parameters<typeof runCiSecretStore>[0]> = {},
	) {
		return runCiSecretStore({
			subcommand: "provision",
			cwd: await tempDir("hobo-secret-store-"),
			values: { home: await tempDir("hobo-secret-store-home-"), ...values },
			env: {},
			now: () => NOW,
			...options,
		});
	}

	it("names the missing coordinates before it contacts a store", async () => {
		expect(await provision({ "fleet-host": stub.url })).toMatchObject({
			ok: false,
			message: expect.stringContaining("--vercel-project-id"),
		});
		expect(
			await provision({ ...LAYOUT, "fleet-host": stub.url }),
		).toMatchObject({
			ok: false,
			message: expect.stringContaining("--owner-email"),
		});
		expect(stub.bodies).toHaveLength(0);
	});

	it("provisions nothing when the coordinates entry is not HoBo's", async () => {
		const runtime = createDefaultYardRuntime();
		stores.push(runtime.store as RuntimeLocalEventStore);
		const refused = await provision(
			{
				...LAYOUT,
				"fleet-host": stub.url,
				"owner-email": "owner@hobo.invalid",
			},
			{
				runtime,
				allowLoopback: true,
				fetch: withGithub,
				bindingStore: ownerSecretStoreBindingStore({
					read: async () => undefined,
					write: async () => undefined,
					async proveWritable(names) {
						throw new InfisicalError("update secret", "ownership-unproven", {
							detail: `${names.join(", ")} is not HoBo's`,
						});
					},
				}),
			},
		);
		expect(refused).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_OWNERSHIP_UNPROVEN",
			message: expect.stringContaining("HOBO_CI_SECRET_STORE_BINDING"),
		});
		expect(stub.bodies).toHaveLength(0);
	});

	it("sends the owner to the dashboard for Infisical Cloud, and names the verbs it knows", async () => {
		expect(await provision(LAYOUT)).toMatchObject({
			ok: true,
			code: "HOBO_CI_SECRET_STORE_CONNECT_IN_DASHBOARD",
		});
		expect(await provision({}, { subcommand: "rotate" })).toMatchObject({
			ok: false,
			message: expect.stringContaining("plan, provision, connect or verify"),
		});
	});
});
