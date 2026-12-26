import "../../../test/setup/isolated-git-environment.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { CredentialResolver } from "@hobo/cd-core";
import { createHoboCli } from "@hobo/commands";
import {
	Availability,
	FleetViewSchema,
	Health,
	MemberState,
	SandboxTier,
} from "@hobo/fleet-core";
import { repoPath } from "@hobo/repo-root";
import { afterEach, describe, expect, it } from "vitest";
import pact from "../contracts/ci-cli.pact.json";
import {
	CI_ACCOUNT_TOKEN_REF,
	type CiFleetStatus,
	ciRepositoryFromRemote,
	createCiCommand,
} from "../src/ci-command.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";
import { githubProof, relayProof } from "./support/ci-runner-evidence.js";
import {
	FAKE_INSTALLATION_TOKEN,
	githubRestFetch,
	installationCredentials,
	routeGithub,
	withInstallation,
} from "./support/github-app-fake.js";
import { ownerStoreEntries } from "./support/owner-store-stand-in.js";

const policy = JSON.parse(
	readFileSync(
		repoPath(
			import.meta.url,
			"packages/internal/ci/core/data-models/fixtures/valid/desired-policy.json",
		),
		"utf8",
	),
);

const FLEET_VIEWS: CiFleetStatus = async () => ({
	ok: true,
	value: [
		{
			fleet: "builds",
			view: create(FleetViewSchema, {
				fleet: "builds",
				asOf: "2026-11-13T00:00:00.000Z",
				members: [
					{
						name: "box-a",
						state: MemberState.ACTIVE,
						availability: Availability.LIVE,
						health: Health.REACHABLE,
						capacity: { freeSlots: 2, totalSlots: 4 },
						sandboxTiers: [SandboxTier.S1_CONTAINER],
					},
				],
				capacity: { live: 1, healthy: 1, totalSlots: 4, freeSlots: 2 },
			}),
		},
	],
});

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

function ownerAccount(
	token: () => string | undefined,
	resolved: string[] = [],
): CredentialResolver {
	return {
		async resolve(ref) {
			resolved.push(ref);
			const value = ref === CI_ACCOUNT_TOKEN_REF ? token() : undefined;
			if (value === undefined)
				throw new OwnerCredentialUnavailable(ref, "not-in-store");
			return { token: value };
		},
	};
}

async function fixture(
	options: {
		remotes?: string;
		interactive?: boolean;
		prompt?: (question: string) => Promise<string>;
		env?: NodeJS.ProcessEnv;
		fetch?: typeof fetch;
		credentialFetch?: typeof fetch;
		ownerStore?: boolean;
		fleetStatus?: CiFleetStatus;
		account?: CredentialResolver | "no-session";
		deps?: Partial<NonNullable<Parameters<typeof createCiCommand>[0]>>;
	} = {},
) {
	const home = await mkdtemp(join(tmpdir(), "hobo-ci-command-"));
	directories.push(home);
	const requests: string[] = [];
	let connected = false;
	const send: typeof fetch =
		options.fetch ??
		(async (url, init) => {
			const path = new URL(String(url)).pathname;
			requests.push(`${init?.method} ${path}`);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer cli-test-token",
			);
			expect(init?.redirect).toBe("error");
			if (path.endsWith("/policy"))
				return Response.json({
					revision: 7,
					account: { id: "account-test" },
					connections: connected
						? [
								{
									repository: "example/project",
									installationId: 42,
									isolatedOnly: true,
									acceptAllMatchingRepositoryJobs: true,
								},
							]
						: [],
				});
			if (path.endsWith("/installations"))
				return Response.json({
					accountId: "account-test",
					installationIds: [42],
				});
			if (path.endsWith("/isolated-connect")) {
				connected = true;
				return Response.json({
					repository: "example/project",
					accountId: "account-test",
					installationId: 42,
					isolatedOnly: true,
					acceptAllMatchingRepositoryJobs: true,
				});
			}
			throw new Error("Unexpected request");
		});
	const deps: Parameters<typeof createCiCommand>[0] = {
		env: {
			HOBO_HOME: home,
			...options.env,
		},
		interactive: options.interactive ?? false,
		fetch: send,
		...(options.credentialFetch !== undefined
			? { credentialFetch: options.credentialFetch }
			: undefined),
		...(options.ownerStore === true
			? { ownerEntries: () => ownerStoreEntries(home) }
			: undefined),
		git: async (args) => {
			if (args[0] === "rev-parse") return home;
			if (args.length === 1) return options.remotes ?? "origin";
			return "git@github.com:example/project.git";
		},
		...options.deps,
	};
	if (options.prompt) deps.prompt = options.prompt;
	if (options.fleetStatus) deps.fleetStatus = options.fleetStatus;
	const account = options.account ?? ownerAccount(() => "cli-test-token");
	if (account !== "no-session") deps.ownerCredentials = () => account;
	const cli = createHoboCli({ commands: { ci: createCiCommand(deps) } });
	return { cli, home, requests };
}

const savedLink = (
	change: Partial<
		Record<"relayOrigin" | "accountId" | "repository", string>
	> = {},
) =>
	JSON.stringify({
		relayOrigin: "https://relay.example",
		accountId: "account-test",
		repository: "example/project",
		...change,
	});

const consent = ["--yes", "--accept-all-matching-jobs"];

describe("hobo ci setup", () => {
	it("shows help without Git, credentials or a Bindle", async () => {
		const { cli, requests, home } = await fixture();
		const result = await cli.run(["ci"], { cwd: home });
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("hobo ci connect");
		expect(result.stdout).not.toContain("hobo ci github");
		expect(requests).toEqual([]);
	});
	it.each([
		"git@github.com:example/project.git",
		"https://github.com/example/project",
		"ssh://git@github.com/example/project.git",
	])("detects GitHub repository from %s", (remote) => {
		expect(ciRepositoryFromRemote(remote)).toBe("example/project");
	});
	it.each([
		"https://github.com.evil.test/example/project",
		"https://token@github.com/example/project",
		"-example/project",
		"https://gitlab.com/example/project",
		"https://github.com/example/project?token=secret",
	])("refuses unsupported remote %s", (remote) => {
		expect(() => ciRepositoryFromRemote(remote)).toThrow();
	});
	it("connects, saves no credential, and revalidates its user-owned link", async () => {
		const { cli, requests, home } = await fixture();
		const first = await cli.run(
			[
				"ci",
				"connect",
				"--relay",
				"https://relay.example",
				...consent,
				"--json",
			],
			{ cwd: home },
		);
		expect(first.exitCode).toBe(0);
		expect(JSON.parse(first.stdout).data.unchanged).toBe(false);
		const files = await readdir(join(home, "ci/links"));
		expect(files).toHaveLength(1);
		const saved = await readFile(
			join(home, "ci/links", files[0] ?? ""),
			"utf8",
		);
		expect(JSON.parse(saved)).toEqual({
			relayOrigin: "https://relay.example",
			accountId: "account-test",
			repository: "example/project",
		});
		expect(saved).not.toContain("cli-test-token");
		const second = await cli.run(["ci", "enable", "--json"], { cwd: home });
		expect(second.exitCode).toBe(0);
		expect(JSON.parse(second.stdout).data.unchanged).toBe(true);
		expect(
			requests.filter((path) => path.includes("isolated-connect")),
		).toHaveLength(2);
	});
	it("does not reuse a connection when live installation validation fails", async () => {
		let calls = 0;
		const { cli, home } = await fixture({
			fetch: async (url, init) => {
				calls++;
				if (String(url).endsWith("/policy"))
					return Response.json(pact.interactions[3]?.response.body);
				expect(String(url)).toBe(
					"https://relay.example/ci/accounts/self/repositories/isolated-connect",
				);
				expect(init?.method).toBe("POST");
				return new Response("removed installation", { status: 404 });
			},
		});
		const result = await cli.run(
			["ci", "enable", "--relay", "https://relay.example", "--json"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout).data.status).toBe(404);
		expect(calls).toBe(2);
		await expect(readdir(join(home, "ci/links"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it("refuses an explicit installation change when setup reuses an existing connection", async () => {
		const { cli, home, requests } = await fixture();
		expect(
			(
				await cli.run(
					["ci", "connect", "--relay", "https://relay.example", ...consent],
					{ cwd: home },
				)
			).exitCode,
		).toBe(0);
		const result = await cli.run(
			["ci", "enable", "--installation-id", "99", "--json"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout).code).toBe(
			"HOBO_CI_INSTALLATION_MISMATCH",
		);
		expect(
			requests.filter((path) => path.includes("isolated-connect")),
		).toHaveLength(1);
		const same = await cli.run(
			["ci", "enable", "--installation-id", "42", "--json"],
			{ cwd: home },
		);
		expect(same.exitCode).toBe(0);
		expect(JSON.parse(same.stdout).data.unchanged).toBe(true);
	});
	it.each(["0", "-1", "abc", "9007199254740992"])(
		"rejects malformed installation ID %s before authenticating",
		async (id) => {
			const { cli, home, requests } = await fixture();
			const result = await cli.run(
				[
					"ci",
					"enable",
					"--relay",
					"https://relay.example",
					...consent,
					`--installation-id=${id}`,
					"--json",
				],
				{ cwd: home },
			);
			expect(result.exitCode).toBe(2);
			expect(requests).toEqual([]);
		},
	);
	it("executes the CLI-to-relay Pact without changing its headers or protobuf payload", async () => {
		let calls = 0;
		const send: typeof fetch = async (url, init) => {
			const interaction = pact.interactions[calls++];
			if (!interaction) throw new Error("Unexpected request");
			expect(String(url)).toBe(
				`https://relay.example${interaction.request.path}`,
			);
			expect(init?.method).toBe(interaction.request.method);
			expect(Object.fromEntries(new Headers(init?.headers))).toEqual(
				Object.fromEntries(new Headers(interaction.request.headers)),
			);
			expect(init?.redirect).toBe("error");
			if ("body" in interaction.request)
				expect(JSON.parse(String(init?.body))).toEqual(
					interaction.request.body,
				);
			else expect(init?.body).toBeUndefined();
			return Response.json(interaction.response.body, {
				status: interaction.response.status,
			});
		};
		const { cli, home } = await fixture({ fetch: send });
		const result = await cli.run(
			["ci", "enable", "--relay", "https://relay.example", ...consent],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		expect(calls).toBe(3);
	});
	it("reports connected status through its Pact interaction, with no fleet table when no authority is configured", async () => {
		const interactions = [pact.interactions[3]];
		let calls = 0;
		const { cli, home } = await fixture({
			fetch: async (url, init) => {
				const interaction = interactions[calls++];
				if (!interaction) throw new Error("Unexpected request");
				expect(String(url)).toBe(
					`https://relay.example${interaction.request.path}`,
				);
				expect(init?.method).toBe(interaction.request.method);
				expect(Object.fromEntries(new Headers(init?.headers))).toEqual(
					Object.fromEntries(new Headers(interaction.request.headers)),
				);
				return Response.json(interaction.response.body, {
					status: interaction.response.status,
				});
			},
		});
		const result = await cli.run(
			["ci", "status", "--relay", "https://relay.example", "--json"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		const { data } = JSON.parse(result.stdout);
		expect(data).toMatchObject({
			connected: true,
			isolated: true,
			installationId: 42,
		});
		expect(data.fleet).toBeUndefined();
		expect(calls).toBe(1);
	});
	it("shows hobo fleet status under the connection status", async () => {
		const { cli, home } = await fixture({
			fetch: async () => Response.json(pact.interactions[3]?.response.body),
			fleetStatus: FLEET_VIEWS,
		});
		const result = await cli.run(
			["ci", "status", "--relay", "https://relay.example"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		const lines = result.stdout.split("\n").map((line) => line.trimEnd());
		const start = lines.findIndex((line) => line.startsWith("CI connected"));
		expect(lines.slice(start, start + 3)).toEqual([
			"CI connected for example/project at https://relay.example.",
			"Fleet builds: 1 member(s) as of 2026-11-13T00:00:00.000Z",
			"MEMBER  STATE   AVAILABILITY  HEALTH     SLOTS  MEMORY  DISK  RELIABILITY  TIER",
		]);
		expect(result.stdout).toMatch(/^box-a\s+active\s+live\s+reachable\s+2\/4/m);
		const json = await cli.run(
			["ci", "status", "--relay", "https://relay.example", "--json"],
			{ cwd: home },
		);
		expect(JSON.parse(json.stdout).data.fleet).toEqual([
			{ fleet: "builds", members: 1, freeSlots: 2, totalSlots: 4 },
		]);
	});
	it("says why the fleet table is missing when the authority refuses", async () => {
		const { cli, home } = await fixture({
			fetch: async () => Response.json(pact.interactions[3]?.response.body),
			fleetStatus: async () => ({
				ok: false,
				error: { code: "unauthenticated", message: "not signed in" },
			}),
		});
		const result = await cli.run(
			["ci", "status", "--relay", "https://relay.example"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("Fleet status unavailable: not signed in");
	});
	it("answers status with the fleet status when no relay can be asked", async () => {
		// No relay selected at all.
		const unselected = await fixture({ fleetStatus: FLEET_VIEWS });
		const first = await unselected.cli.run(["ci", "status"], {
			cwd: unselected.home,
		});
		expect(first.exitCode).toBe(0);
		expect(first.stdout).toContain("No CI relay is selected.");
		expect(first.stdout).toMatch(/^box-a\s+active/m);
		expect(unselected.requests).toEqual([]);
		// A relay, but no credential to ask it with.
		const noToken = await fixture({
			account: "no-session",
			fleetStatus: FLEET_VIEWS,
		});
		const second = await noToken.cli.run(
			["ci", "status", "--relay", "https://relay.example", "--json"],
			{ cwd: noToken.home },
		);
		expect(second.exitCode).toBe(0);
		expect(JSON.parse(second.stdout).data).toMatchObject({
			source: "fleet",
			fleet: [{ fleet: "builds", members: 1 }],
		});
		expect(noToken.requests).toEqual([]);
		// A relay that cannot be reached.
		const f = await fixture({
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
			fleetStatus: FLEET_VIEWS,
		});
		const unreachable = await f.cli.run(
			["ci", "status", "--relay", "https://relay.example"],
			{ cwd: f.home },
		);
		expect(unreachable.exitCode).toBe(0);
		expect(unreachable.stdout).toContain("The CI relay could not be reached.");
		expect(unreachable.stdout).toMatch(/^box-a\s+active/m);
	});
	it("answers as before when offline and no fleet authority is configured", async () => {
		const none = await fixture();
		const unselected = await none.cli.run(["ci", "status"], { cwd: none.home });
		expect(unselected.exitCode).toBe(2);
		expect(unselected.stdout).toContain("Select your CI relay");
		const noToken = await fixture({ account: "no-session" });
		const unauthenticated = await noToken.cli.run(
			["ci", "status", "--relay", "https://relay.example", "--json"],
			{ cwd: noToken.home },
		);
		expect(unauthenticated.exitCode).not.toBe(0);
		expect(unauthenticated.stdout).toContain(
			"HOBO_CI_ACCOUNT_CREDENTIAL_UNAVAILABLE",
		);
		expect(unauthenticated.stdout).toContain("choose_secret_store");
		const notInStore = await fixture({
			account: ownerAccount(() => undefined),
		});
		const missing = await notInStore.cli.run(
			["ci", "enable", "--relay", "https://relay.example", ...consent],
			{ cwd: notInStore.home },
		);
		expect(missing.exitCode).not.toBe(0);
		expect(missing.stdout).toContain("owner://HOBO_CI_ACCOUNT_TOKEN");
		const enabling = await fixture({ fleetStatus: FLEET_VIEWS });
		const enable = await enabling.cli.run(["ci", "enable", ...consent], {
			cwd: enabling.home,
		});
		expect(enable.exitCode).toBe(2);
		expect(enable.stdout).toContain("Select your CI relay");
	});
	it("requires an explicit remote choice when several exist without a terminal", async () => {
		const { cli, requests, home } = await fixture({
			remotes: "origin\nupstream",
		});
		const result = await cli.run(
			["ci", "enable", "--relay", "https://relay.example", ...consent],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(2);
		expect(result.stdout).toContain("--remote");
		expect(requests).toEqual([]);
	});
	it("requires both unattended setup acknowledgments", async () => {
		const { cli, requests, home } = await fixture();
		for (const flags of [[], ["--yes"], ["--accept-all-matching-jobs"]]) {
			const result = await cli.run(
				["ci", "enable", "--relay", "https://relay.example", ...flags],
				{ cwd: home },
			);
			expect(result.exitCode).toBe(2);
		}
		expect(requests.every((path) => path.endsWith("/policy"))).toBe(true);
	});
	it("confirms repository/account/runner access interactively", async () => {
		const questions: string[] = [];
		const { cli, home } = await fixture({
			interactive: true,
			prompt: async (question) => {
				questions.push(question);
				return "yes";
			},
		});
		const result = await cli.run(
			["ci", "connect", "--relay", "https://relay.example"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		expect(questions.join()).toContain("example/project");
		expect(questions.join()).toContain("account-test");
		expect(questions.join()).toContain("fork pull requests");
	});
	it("does not mutate after a declined confirmation", async () => {
		const { cli, requests, home } = await fixture({
			interactive: true,
			prompt: async () => "no",
		});
		const result = await cli.run(
			["ci", "connect", "--relay", "https://relay.example"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("cancelled");
		expect(requests.some((path) => path.includes("isolated-connect"))).toBe(
			false,
		);
	});
	it("rejects a credential-bearing or insecure relay before reading credentials", async () => {
		const { cli, requests, home } = await fixture();
		for (const relay of [
			"http://relay.example",
			"https://secret@relay.example",
			"https://relay.example/path",
		])
			expect(
				(
					await cli.run(["ci", "enable", "--relay", relay, ...consent], {
						cwd: home,
					})
				).exitCode,
			).toBe(2);
		expect(requests).toEqual([]);
	});
	it("does not save success when the relay returns an incomplete connection", async () => {
		const { cli, home } = await fixture({
			fetch: async (url) =>
				Response.json(
					String(url).endsWith("/policy")
						? { revision: 7, account: { id: "account-test" } }
						: String(url).endsWith("/installations")
							? { accountId: "account-test", installationIds: [42] }
							: {},
				),
		});
		const result = await cli.run(
			[
				"ci",
				"enable",
				"--relay",
				"https://relay.example",
				...consent,
				"--json",
			],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout).code).toBe(
			"HOBO_CI_CONNECTION_UNCONFIRMED",
		);
		await expect(readdir(join(home, "ci/links"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it("does not label a legacy bridge connection as isolated CI readiness", async () => {
		const { cli, home } = await fixture({
			fetch: async () =>
				Response.json({
					revision: 7,
					account: { id: "account-test" },
					connections: [{ repository: "example/project" }],
				}),
		});
		const result = await cli.run(
			[
				"ci",
				"enable",
				"--relay",
				"https://relay.example",
				...consent,
				"--json",
			],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout).code).toBe("HOBO_CI_CONNECTION_MODE");
	});
	it("keeps GitHub run validation independent of a damaged relay link", async () => {
		const { cli, home } = await fixture();
		expect(
			(
				await cli.run(
					["ci", "enable", "--relay", "https://relay.example", ...consent],
					{ cwd: home },
				)
			).exitCode,
		).toBe(0);
		const [file] = await readdir(join(home, "ci/links"));
		await writeFile(join(home, "ci/links", file ?? ""), "damaged link");
		const result = await cli.run(["ci", "list", "--limit", "101", "--json"], {
			cwd: home,
		});
		expect(result.exitCode).toBe(2);
		expect(JSON.parse(result.stdout).message).toContain("--limit");
	});
	it("checks saved account continuity before any setup mutation", async () => {
		let account = "account-test";
		let mutations = 0;
		const { cli, home } = await fixture({
			fetch: async (url, init) => {
				if (String(url).endsWith("/policy"))
					return Response.json({ revision: 7, account: { id: account } });
				if (String(url).endsWith("/installations"))
					return Response.json({ accountId: account, installationIds: [42] });
				if (init?.method === "POST") {
					mutations++;
					return Response.json({
						repository: "example/project",
						accountId: account,
						installationId: 42,
						isolatedOnly: true,
						acceptAllMatchingRepositoryJobs: true,
					});
				}
				throw new Error("Unexpected request");
			},
		});
		expect(
			(
				await cli.run(
					["ci", "enable", "--relay", "https://relay.example", ...consent],
					{ cwd: home },
				)
			).exitCode,
		).toBe(0);
		account = "another-account";
		const result = await cli.run(["ci", "enable", ...consent, "--json"], {
			cwd: home,
		});
		expect(JSON.parse(result.stdout).code).toBe("HOBO_CI_ACCOUNT_MISMATCH");
		const renamed = await cli.run(
			["ci", "enable", "--repo", "EXAMPLE/PROJECT", ...consent, "--json"],
			{ cwd: home },
		);
		expect(JSON.parse(renamed.stdout).code).toBe("HOBO_CI_ACCOUNT_MISMATCH");
		expect(mutations).toBe(1);
	});
	it("checks saved account continuity for an equivalent noncanonical relay origin", async () => {
		const { cli, home, requests } = await fixture();
		expect(
			(
				await cli.run(
					["ci", "enable", "--relay", "https://relay.example", ...consent],
					{ cwd: home },
				)
			).exitCode,
		).toBe(0);
		const [file] = await readdir(join(home, "ci/links"));
		await writeFile(
			join(home, "ci/links", file ?? ""),
			JSON.stringify({
				relayOrigin: "https://RELAY.example:443/",
				accountId: "previous-account",
				repository: "example/project",
			}),
		);
		const result = await cli.run(["ci", "enable", ...consent, "--json"], {
			cwd: home,
		});
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout).code).toBe("HOBO_CI_ACCOUNT_MISMATCH");
		expect(
			requests.filter((path) => path.includes("isolated-connect")),
		).toHaveLength(1);
	});
	it("reads the repository and its project file from Git itself", async () => {
		const asked: string[] = [];
		const { cli, home } = await fixture({
			deps: { git: undefined },
			env: {
				HOBO_CI_PROJECT_CONFIG: "relays.json",
				HOBO_CI_ENVIRONMENT: "next",
			},
			fetch: async (url) => {
				asked.push(new URL(String(url)).origin);
				return Response.json({ revision: 7, account: { id: "account-test" } });
			},
		});
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: home, stdio: "ignore" });
		git("init");
		git("remote", "add", "origin", "https://github.com/example/project.git");
		const environment = (relayOrigin: string) => ({ relayOrigin, policy });
		await writeFile(
			join(home, "relays.json"),
			JSON.stringify({
				defaultEnvironment: "main",
				environments: {
					main: environment("https://main.example"),
					next: environment("https://next.example"),
				},
			}),
		);
		await mkdir(join(home, "nested"));
		const result = await cli.run(["ci", "status"], {
			cwd: join(home, "nested"),
		});
		expect(result.stdout).toContain("example/project");
		expect(result.exitCode).toBe(0);
		expect(asked).toEqual(["https://next.example"]);
	});

	it("reconnects through the one remote that matches the saved link", async () => {
		const urls = {
			origin: "git@github.com:someone/fork.git",
			upstream: "https://github.com/example/project.git",
			mirror: "https://git.example/project.git",
		};
		const { cli, home, requests } = await fixture({
			deps: {
				git: async (args) => {
					if (args[0] === "rev-parse") return home;
					if (args.length === 1) return Object.keys(urls).join("\n");
					return (
						Object.entries(urls).find(([name]) => name === args[2])?.[1] ?? ""
					);
				},
			},
		});
		const enable = (...args: string[]) =>
			cli.run(["ci", "enable", ...args, ...consent], { cwd: home });
		expect(
			(await enable("--relay", "https://relay.example", "--remote", "upstream"))
				.exitCode,
		).toBe(0);
		requests.length = 0;
		expect((await enable()).exitCode).toBe(0);
		expect(requests.length).toBeGreaterThan(0);
		urls.origin = "git@github.com:example/project.git";
		requests.length = 0;
		const ambiguous = await enable();
		expect(ambiguous.exitCode).toBe(2);
		expect(ambiguous.stdout).toContain("--remote");
		expect(requests).toEqual([]);
	});

	it.each([
		["https://relay.example", false],
		["http://localhost:8787", true],
		["http://127.0.0.1:8787", true],
	])(
		"asks the project's relay %s with loopback allowed: %s",
		async (relayOrigin, allowInsecureLoopback) => {
			const asked: string[] = [];
			const { cli, home } = await fixture({
				fetch: async (url) => {
					asked.push(new URL(String(url)).origin);
					return Response.json({
						revision: 7,
						account: { id: "account-test" },
					});
				},
			});
			await mkdir(join(home, ".hobo"));
			await writeFile(
				join(home, ".hobo/ci.json"),
				JSON.stringify({
					defaultEnvironment: "local",
					environments: {
						local: { relayOrigin, allowInsecureLoopback, policy },
					},
				}),
			);
			const result = await cli.run(["ci", "status"], { cwd: home });
			expect(result.exitCode).toBe(0);
			expect(asked).toEqual([relayOrigin]);
		},
	);

	it.each([
		["a damaged link", "{"],
		...[
			"not an origin",
			"http://relay.example",
			"https://user@relay.example",
			"https://relay.example/path",
			"https://relay.example/?query",
		].map((relayOrigin) => [
			`the relay ${relayOrigin}`,
			savedLink({ relayOrigin }),
		]),
		["an account no relay issues", savedLink({ accountId: "not an account" })],
		["a repository that is not one", savedLink({ repository: "project" })],
	])("asks to reconnect when the saved link holds %s", async (_, link) => {
		const { cli, home, requests } = await fixture();
		await cli.run(
			["ci", "enable", "--relay", "https://relay.example", ...consent],
			{ cwd: home },
		);
		const [file] = await readdir(join(home, "ci/links"));
		await writeFile(join(home, "ci/links", file ?? ""), link);
		requests.length = 0;
		const result = await cli.run(["ci", "status"], { cwd: home });
		expect(result.exitCode).toBe(2);
		expect(result.stdout).toContain("The saved CI link is invalid");
		expect(requests).toEqual([]);
	});

	it.each([undefined, "", "not an account"])(
		"changes nothing when the relay names the account %j",
		async (id) => {
			const methods: string[] = [];
			const { cli, home } = await fixture({
				fetch: async (_url, init) => {
					methods.push(init?.method ?? "GET");
					return Response.json({ revision: 7, account: { id } });
				},
			});
			const result = await cli.run(
				["ci", "enable", "--relay", "https://relay.example", ...consent],
				{ cwd: home },
			);
			expect(result.exitCode).not.toBe(0);
			expect(methods).toEqual(["GET"]);
		},
	);

	it("prints the App installation page when the account has no installation", async () => {
		const { cli, home } = await fixture({
			fetch: async (url) =>
				Response.json(
					String(url).endsWith("/policy")
						? { revision: 7, account: { id: "account-test" } }
						: { accountId: "account-test", installationIds: [] },
				),
		});
		const result = await cli.run(
			["ci", "enable", "--relay", "https://relay.example", ...consent],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain(
			"https://relay.example/ci/app-registration/setup",
		);
	});
	it("reads no account credential from the environment or a token file", async () => {
		const resolved: string[] = [];
		const { cli, home } = await fixture({
			env: { HOBO_CI_ACCOUNT_TOKEN: "environment-token" },
			account: ownerAccount(() => undefined, resolved),
			fetch: async () => {
				throw new Error("no request without the owner's credential");
			},
		});
		const token = join(home, "token");
		await writeFile(token, "file-token");
		const fromFile = await cli.run(
			[
				"ci",
				"enable",
				"--relay",
				"https://relay.example",
				"--token-file",
				token,
				...consent,
			],
			{ cwd: home },
		);
		expect(fromFile.exitCode).toBe(2);
		const fromEnvironment = await cli.run(
			["ci", "enable", "--relay", "https://relay.example", ...consent],
			{ cwd: home },
		);
		expect(fromEnvironment.exitCode).not.toBe(0);
		expect(fromEnvironment.stdout).toContain(
			"HOBO_CI_ACCOUNT_CREDENTIAL_UNAVAILABLE",
		);
		expect(resolved).toEqual([CI_ACCOUNT_TOKEN_REF]);
	});
	it("keeps the owner's account credential out of JSON failures", async () => {
		const { cli, home } = await fixture({
			account: ownerAccount(() => "private-token"),
			fetch: async () =>
				new Response("sensitive response body", { status: 403 }),
		});
		const result = await cli.run(
			[
				"ci",
				"enable",
				"--relay",
				"https://relay.example",
				...consent,
				"--json",
				"--verbose",
			],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain("403");
		expect(result.stdout + result.stderr).not.toContain("private-token");
		expect(result.stdout + result.stderr).not.toContain(
			"sensitive response body",
		);
	});
	it("pins the owner's credential for one invocation even when the store entry rotates", async () => {
		let calls = 0;
		let stored = "original-account-token";
		const resolved: string[] = [];
		const { cli, home } = await fixture({
			account: ownerAccount(() => stored, resolved),
			fetch: async (_url, init) => {
				expect(new Headers(init?.headers).get("authorization")).toBe(
					"Bearer original-account-token",
				);
				const interaction = pact.interactions[calls++];
				if (!interaction) throw new Error("Unexpected request");
				if (calls === 1) stored = "rotated-different-account-token";
				return Response.json(interaction.response.body);
			},
		});
		const result = await cli.run(
			["ci", "enable", "--relay", "https://relay.example", ...consent],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		expect(calls).toBe(3);
		expect(resolved).toEqual([CI_ACCOUNT_TOKEN_REF]);
	});
	it("reports a committed connection separately from failure to save its local link", async () => {
		const { cli, home, requests } = await fixture();
		const blocked = join(home, "not-a-directory");
		await writeFile(blocked, "fixture");
		const result = await cli.run(
			[
				"ci",
				"enable",
				"--repo",
				"example/project",
				"--relay",
				"https://relay.example",
				"--home",
				blocked,
				...consent,
				"--json",
			],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout).code).toBe("HOBO_CI_LINK_SAVE_FAILED");
		expect(
			requests.filter((path) => path.includes("isolated-connect")),
		).toHaveLength(1);
	});
	it("rejects connection-only flags on run commands before reading credentials", async () => {
		const { cli, home, requests } = await fixture();
		const result = await cli.run(
			["ci", "logs", "123", "--relay", "https://relay.example", "--json"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(2);
		expect(requests).toEqual([]);
	});
	it("passes repeated --runs-on labels to provider setup", async () => {
		const { cli, home, requests } = await fixture();
		const result = await cli.run(
			[
				"ci",
				"connect",
				"blacksmith",
				"--org",
				"hobo-labs",
				"--runs-on",
				"blacksmith-2vcpu-ubuntu-2404",
				"--runs-on",
				"blacksmith-4vcpu-ubuntu-2404",
				"--dry-run",
				"--json",
			],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout).data.integration.runsOn).toEqual([
			"blacksmith-2vcpu-ubuntu-2404",
			"blacksmith-4vcpu-ubuntu-2404",
		]);
		expect(requests).toEqual([]);
	});
	it("rejects an invalid explicit --repo instead of using origin", async () => {
		const { cli, home, requests } = await fixture();
		const result = await cli.run(
			["ci", "signals", "--repo", "not-a-repository", "--json"],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(2);
		expect(JSON.parse(result.stdout).message).toContain(
			"--repo <owner/name> must be a GitHub owner/name",
		);
		expect(requests).toEqual([]);
	});
	it("forwards credentialFetch to secret-store credentials, not the relay fetch", async () => {
		const credentialSeen: string[] = [];
		const credentialFetch: typeof fetch = async (url, init) => {
			const target = new URL(String(url));
			credentialSeen.push(
				`${init?.method ?? "GET"} ${target.host}${target.pathname}`,
			);
			if (target.host !== "api.github.com")
				return Response.json({}, { status: 404 });
			if (target.pathname === "/repos/Hobo-Labs/HoBo")
				return Response.json({
					id: 1274791462,
					name: "HoBo",
					owner: { login: "Hobo-Labs", id: 344805935 },
				});
			if (
				target.pathname ===
				"/repos/Hobo-Labs/HoBo/actions/oidc/customization/sub"
			)
				return Response.json({
					use_default: true,
					use_immutable_subject: true,
					sub_claim_prefix: "repo:Hobo-Labs@344805935/HoBo@1274791462",
				});
			return Response.json({ message: "Not Found" }, { status: 404 });
		};
		const resolved: string[] = [];
		const { cli, home, requests } = await fixture({
			account: {
				async resolve(ref) {
					resolved.push(ref);
					if (ref !== "github-app://Hobo-Labs/HoBo")
						throw new OwnerCredentialUnavailable(ref, "not-in-store");
					return { token: "synthetic-installation-token" };
				},
			},
			credentialFetch,
			ownerStore: true,
		});
		const result = await cli.run(
			[
				"ci",
				"secret-store",
				"connect",
				"--project-id",
				"proj-runtime",
				"--relay-identity-id",
				"relay-identity",
				"--deploy-identity-id",
				"deploy-identity",
				"--team",
				"team_BRBUnG6uGhSsVV3EG5GFV3FM",
				"--repo",
				"Hobo-Labs/HoBo",
				"--json",
			],
			{ cwd: home },
		);
		expect(result.exitCode).toBe(0);
		expect(requests).toEqual([]);
		expect(resolved).toEqual(["github-app://Hobo-Labs/HoBo"]);
		expect(credentialSeen).toEqual([
			"GET api.github.com/repos/Hobo-Labs/HoBo",
			"GET api.github.com/repos/Hobo-Labs/HoBo/actions/oidc/customization/sub",
		]);
	});

	it.each<readonly [string, string]>([
		["fleet --region eu", "--region does not apply to hobo ci fleet"],
		["connect github extra", "no additional positional arguments"],
		["route --platform linux-x64", "hobo ci route --hosted"],
		["enable --pair code", "--pair applies only to hobo ci providers"],
		["secret-store", "plan, provision, connect or verify"],
		["secret-store plan --engine x", "--engine does not apply"],
		[
			"status --fleet-host https://x.test",
			"only applies to hobo ci secret-store",
		],
		["serve extra", "takes no positional arguments"],
		["providers --yes", "hobo ci providers --relay"],
		["connect blacksmith extra", "takes one provider"],
		["connect blacksmith --remote origin", "--remote does not apply"],
		[
			"connect blacksmith --relay https://relay.example --config ci.json",
			"Choose --relay",
		],
		["enable --runs-on fast", "only applies to hobo ci connect <provider>"],
		["enable extra", "takes no positional arguments"],
		["status --branch main", "Run filters are not supported"],
		["enable --repo example/project --remote origin", "not both"],
		["enable --remote missing", "selected Git remote does not exist"],
		["enable --relay not-a-url", "valid HTTPS relay origin"],
	])(
		"refuses `hobo ci %s` before it contacts anything",
		async (line, reason) => {
			const { cli, home, requests } = await fixture();
			const result = await cli.run(["ci", ...line.split(" "), "--json"], {
				cwd: home,
			});
			expect(result.exitCode, result.stdout).toBe(2);
			expect(JSON.parse(result.stdout).message).toContain(reason);
			expect(requests).toEqual([]);
		},
	);

	it("hands every serve option to the relay at the repository root", async () => {
		const served: Parameters<
			NonNullable<NonNullable<Parameters<typeof createCiCommand>[0]>["serve"]>
		>[0][] = [];
		const { cli, home } = await fixture({
			deps: {
				serve: async (input) => {
					served.push(input);
					return { message: "served" };
				},
			},
		});
		const text = {
			host: "127.0.0.1",
			port: "0",
			url: "http://127.0.0.1:1",
			endpoint: "http://127.0.0.1:2",
			origin: "http://127.0.0.1:3",
			"base-url": "/ci",
			environment: "dev",
			config: "ci.json",
			admission: "pull",
			repo: "example/project",
			remote: "origin",
			"installation-id": "42",
			home,
			db: "relay.db",
		};
		const result = await cli.run(
			[
				"ci",
				"serve",
				...Object.entries(text).flatMap(([name, value]) => [
					`--${name}`,
					value,
				]),
				...["trust-proxy", "allow-insecure", "with-worker", "no-agent"].map(
					(name) => `--${name}`,
				),
				"--print-config",
				"--engine",
				"one",
				"--engine",
				"two",
			],
			{ cwd: join(home, "nested") },
		);
		expect(result.exitCode, result.stdout).toBe(0);
		const {
			"base-url": baseUrl,
			"installation-id": installationId,
			...same
		} = text;
		expect(served).toEqual([
			expect.objectContaining({
				cwd: home,
				options: {
					...same,
					baseUrl,
					installationId,
					trustProxy: true,
					allowInsecure: true,
					withWorker: true,
					noAgent: true,
					printConfig: true,
					engines: ["one", "two"],
				},
			}),
		]);
	});

	it("needs a repository when it runs outside one", async () => {
		const { cli, home, requests } = await fixture({
			deps: {
				git: async () => {
					throw new Error("not a git repository");
				},
			},
		});
		for (const command of ["serve", "signals", "enable"]) {
			const result = await cli.run(["ci", command, "--json"], { cwd: home });
			expect(result.exitCode, command).toBe(2);
			expect(JSON.parse(result.stdout).message).toContain("--repo owner/name");
		}
		expect(requests).toEqual([]);
	});

	it("asks for the remote, relay and consent it was not given", async () => {
		const questions: string[] = [];
		const { cli, home, requests } = await fixture({
			remotes: "origin\nupstream",
			interactive: true,
			prompt: async (question) => {
				questions.push(question);
				if (question.startsWith("Git remote")) return " upstream ";
				if (question.includes("origin:")) return " https://relay.example ";
				return "yes";
			},
		});
		const result = await cli.run(["ci", "enable"], { cwd: home });
		expect(result.exitCode, result.stdout).toBe(0);
		expect(questions[0]).toBe("Git remote (origin, upstream): ");
		expect(questions[1]).toBe("HoBo CI relay HTTPS origin: ");
		expect(requests.some((row) => row.endsWith("/isolated-connect"))).toBe(
			true,
		);
	});

	it("refuses an account whose installations belong to another account", async () => {
		const { cli, home } = await fixture({
			fetch: async (url) =>
				Response.json(
					String(url).endsWith("/policy")
						? { revision: 7, account: { id: "account-test" }, connections: [] }
						: { accountId: "another-account", installationIds: [42] },
				),
		});
		const result = await cli.run(
			[
				"ci",
				"enable",
				"--relay",
				"https://relay.example",
				...consent,
				"--json",
			],
			{ cwd: home },
		);
		expect(result.exitCode).not.toBe(0);
		expect(JSON.parse(result.stdout).ok).toBe(false);
	});
});

describe("hobo ci verify-runner", () => {
	const leaseId = "c1db29f5-3618-48a7-a243-e24afbbddcce";
	type Evidence =
		| (typeof relayProof.interactions)[number]["response"]["body"]
		| (typeof githubProof.interactions)[number]["response"]["body"];
	const verify = [leaseId, "--relay", "https://relay.example"];
	async function check(
		change: (path: string, body: Evidence) => Response | undefined = () =>
			undefined,
		args = verify,
	) {
		const app = installationCredentials();
		const paths: string[] = [];
		const github = githubRestFetch(({ path, method, redirect }) => {
			const interaction = githubProof.interactions.find(
				(x) => x.request.path === path,
			);
			if (
				!interaction ||
				method !== interaction.request.method ||
				redirect !== "error"
			)
				throw new Error("Unexpected GitHub request");
			const { body, status } = interaction.response;
			return change(path, body) ?? Response.json(body, { status });
		});
		const { cli, home } = await fixture({
			account: withInstallation(
				ownerAccount(() => "cli-test-token"),
				app,
			),
			fetch: routeGithub(github.fetch, async (url, init) => {
				const request = new Request(url, init);
				const interaction = relayProof.interactions.find(
					(x) => request.url === `https://relay.example${x.request.path}`,
				);
				if (
					!interaction ||
					request.method !== interaction.request.method ||
					request.redirect !== "error" ||
					request.headers.get("authorization") !== "Bearer cli-test-token"
				)
					throw new Error("Unexpected relay request");
				paths.push(interaction.request.path);
				return (
					change(interaction.request.path, interaction.response.body) ??
					Response.json(interaction.response.body)
				);
			}),
		});
		const result = await cli.run(["ci", "verify-runner", ...args, "--json"], {
			cwd: home,
		});
		for (const value of [
			FAKE_INSTALLATION_TOKEN,
			"cli-test-token",
			"private detail",
		])
			expect(result.stdout + result.stderr).not.toContain(value);
		return { result, paths, github, app };
	}
	it("binds a Jog pin to both workflow attempts, one JIT runner and its removal", async () => {
		const { result, paths, github, app } = await check();
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(JSON.parse(result.stdout).data).toMatchObject({
			liveWorkflowExecutionProven: true,
			provider: "jog",
			jobId: 205,
			hostRunId: 101,
			runAttempt: 2,
			runnerId: 510,
			runnerRemoved: true,
			leaseId,
		});
		expect(paths).toEqual(relayProof.interactions.map((x) => x.request.path));
		expect(github.paths()).toEqual(
			githubProof.interactions.map((x) => x.request.path),
		);
		expect(app.asked).toHaveLength(1);
	});
	it("verifies a bare hobo manifest only on its granted target", async () => {
		const { result } = await check((path, body) => {
			if (path.endsWith(`/leases/${leaseId}`))
				return Response.json(
					Object.assign({}, body, {
						requestedLabel: "hobo",
						machine: { vcpus: 4 },
						runnerGrant: {
							targets: [
								JSON.stringify([
									"small",
									"jog",
									"runner-account",
									"gh-actions",
									"jog-4vcpu",
									null,
									null,
								]),
							],
							expiresAt: "2026-12-18T10:10:00Z",
						},
					}),
				);
			if (path.endsWith("/jobs/205"))
				return Response.json(Object.assign({}, body, { labels: ["hobo"] }));
			return undefined;
		});
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(JSON.parse(result.stdout).data).toMatchObject({
			liveWorkflowExecutionProven: true,
			requestedLabel: "hobo",
			provider: "jog",
		});
	});
	it("keeps permission checks separate from proof of work", async () => {
		const { result, paths, github } = await check(undefined, [
			"--permissions-only",
			"--relay",
			"https://relay.example",
		]);
		expect(result.exitCode, result.stdout + result.stderr).toBe(0);
		expect(JSON.parse(result.stdout).data.liveWorkflowExecutionProven).toBe(
			false,
		);
		expect(paths).toEqual([]);
		expect(github.paths()).toHaveLength(2);
	});
	it.each([
		[`/leases/${leaseId}`, { state: "claimed" }],
		[`/leases/${leaseId}`, { actualJobId: 999 }],
		[`/leases/${leaseId}`, { providerAccountId: "other" }],
		[`/leases/${leaseId}`, { settledAt: "2026-12-18T10:00:20Z" }],
		[`/leases/${leaseId}`, { machine: { vcpus: 4 } }],
		["/attempts/2", { run_attempt: 1 }],
		[
			"/actions/runners",
			{ total_count: 1, runners: [{ id: 510, name: "still-live" }] },
		],
		["/jobs/205", { runner_id: 99 }],
		["/jobs/205", { runner_name: "other" }],
		["/jobs/205", { labels: ["hobo@blacksmith"] }],
		[
			"/jobs/205",
			{
				steps: [
					{ name: "Set up job", status: "completed", conclusion: "success" },
				],
			},
		],
		["/jobs/205", { conclusion: "failure" }],
		["/runs/101", { head_sha: "a".repeat(40) }],
		["/runs/101", { display_title: "HoBo lease other" }],
		["/runs/101", { conclusion: "cancelled" }],
		["/attempts/1/jobs?per_page=100", { total_count: 2 }],
	] as const)(
		"refuses mismatched evidence from %s %j",
		async (suffix, fields) => {
			const { result } = await check((path, body) =>
				path.endsWith(suffix)
					? Response.json(Object.assign({}, body, fields))
					: undefined,
			);
			expect(result.exitCode).not.toBe(0);
			expect(JSON.parse(result.stdout).code).toBe("HOBO_CI_RUNNER_UNVERIFIED");
		},
	);
	it.each([200, 401, 403, 429, 503])(
		"does not interpret runner status %s as removal",
		async (status) => {
			const { result } = await check((path) =>
				path.endsWith("/runners/510")
					? Response.json({ message: "private detail" }, { status })
					: undefined,
			);
			expect(result.exitCode).not.toBe(0);
			expect(JSON.parse(result.stdout).code).toBe("HOBO_CI_RUNNER_UNVERIFIED");
		},
	);
	it("requires the owner's App installation and an explicit trusted relay", async () => {
		const { cli, home, requests } = await fixture({ account: "no-session" });
		for (const args of [
			["--permissions-only"],
			verify,
			[leaseId, "--relay", "http://example.com"],
			[...verify, "--permissions-only"],
		]) {
			const result = await cli.run(["ci", "verify-runner", ...args, "--json"], {
				cwd: home,
			});
			expect(result.exitCode).not.toBe(0);
		}
		expect(requests).toEqual([]);
	});
});
