import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindle } from "@hobo/bindles";
import {
	createFixtureSession,
	deploymentIdFor,
	persistSession,
} from "@hobo/commands";
import { parseCliRequest } from "@hobo/commands/argv";
import {
	collectStream,
	foldDeploymentOwnership,
	holdDeployment,
} from "@hobo/control-plane";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, expect, it, vi } from "vitest";
import { initBareMetalYard } from "../src/bare-metal-yard.js";
import { resolveEmbeddedBindlePlacement } from "../src/broker-runtime.js";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { applyClaimCommand, loadClaimState } from "../src/claim-plane.js";
import { createComposedHoboCli } from "../src/cli.js";
import {
	appendServerEvent,
	type ServerHold,
} from "../src/dedicated-server-journal.js";
import { saveHoboProfile } from "../src/hobo-profile.js";
import { installRuntime } from "../src/installed-runtimes.js";
import * as containers from "../src/local-containers.js";
import { localTrialRef } from "../src/local-trial.js";
import { operationalSession } from "../src/operational-session.js";
import { createDefaultYardRuntime } from "../src/platform/compose.js";
import {
	holdLocalDeployment,
	localDeploymentHidden,
	operatingSystemAccount,
	projectScope,
	withLocalStore,
} from "../src/project-ownership.js";
import { createRelayOwnerSessions } from "../src/relay-owner-session.js";

const roots: string[] = [];
const stores: { close?: () => void }[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const store of stores.splice(0)) store.close?.();
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

function hash(input: string) {
	return createHash("sha256").update(input).digest("hex");
}

async function fixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "hobo-admission-")));
	roots.push(root);
	const projectDir = join(root, "app");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(join(projectDir, "src"), { recursive: true });
	await writeFile(join(projectDir, "src/bindle.mjs"), "export default {};");
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	await chmod(hoboHome, 0o700);
	const policy = JSON.stringify({
		schemaVersion: "hobo.local-containers/v1",
		projectDir,
		composeSha256: hash("compose"),
		images: { web: `sha256:${hash("web")}` },
		assets: {},
		files: {},
		secrets: {},
	});
	const approval = join(approvals, `${hash(projectDir)}.json`);
	await writeFile(approval, policy, { mode: 0o600 });
	const env: NodeJS.ProcessEnv = {
		HOBO_SESSION_MODE: "required",
		HOBO_HOME: hoboHome,
	};
	const contacted = vi.fn(async () =>
		Response.json({ error: "not_configured" }, { status: 409 }),
	);
	const admit = async (...argv: string[]) => {
		const parsed = parseCliRequest(argv, { cwd: projectDir });
		if ("result" in parsed) throw new Error(parsed.result.stderr);
		const sessions = createRelayOwnerSessions({
			now: () => 0,
			sleep: async () => {},
			fetch: contacted,
		});
		try {
			return await operationalSession({
				argv,
				request: parsed.request,
				env,
				sessions,
				present: async () => {},
				fetch: contacted,
			});
		} finally {
			sessions.close();
		}
	};
	return {
		admit,
		approval,
		contacted,
		digest: `sha256:${hash(policy)}` as const,
		env,
		hoboHome,
		policy,
		projectDir,
		root,
	};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function selectBroker({ hoboHome }: Fixture, brokerUri: string) {
	saveHoboProfile(hoboHome, {
		schemaVersion: "hobo.profile/v1",
		defaultBrokerUri: brokerUri,
		updatedAt: "2026-01-01T00:00:00.000Z",
	});
}

it("runs approved local containers without a hosted sign-in, for up and down alone", async () => {
	const app = await fixture();
	const approved = { approvedContainers: app.digest };
	expect(await app.admit("up")).toEqual(approved);
	expect(await app.admit("down")).toEqual(approved);
	expect(await app.admit("down", "--delete")).toEqual(approved);
	expect(
		await app.admit("up", "--home", app.hoboHome, "--what-if", "--json"),
	).toEqual(approved);
	expect(app.contacted).not.toHaveBeenCalled();
	for (const argv of [
		["claim", "account"],
		["ci", "status"],
		["cd", "status"],
		["cd", "up"],
		["new", "sample"],
	]) {
		app.contacted.mockClear();
		expect(await app.admit(...argv), argv.join(" ")).toBe("denied");
		expect(app.contacted, argv.join(" ")).toHaveBeenCalled();
	}
});

async function recordTrial({ hoboHome, projectDir }: Fixture) {
	const store = createRuntimeLocalEventStore({
		dataDir: join(hoboHome, "runtime"),
	});
	try {
		const now = Date.now();
		const snapshot = await loadClaimState(
			{ store },
			await localTrialRef(projectDir),
			now,
		);
		await applyClaimCommand({ store }, snapshot, {
			kind: "ReserveGuestLease",
			lease: {
				schemaVersion: "hobo.guest-lease/v1",
				id: "trial-sample",
				subjectRef: `docker-engine://local/${hash(projectDir)}`,
				bootstrapStrategyRef: "bootstrap.docker-engine.owner-approval/v1",
				bootstrapClass: "local",
				createdAt: now,
				expiresAt: now + 3_600_000,
				renewable: false,
				renewalCount: 0,
				cleanupPolicy: "delete",
				status: "active",
				fencingToken: snapshot.state.fencingToken,
			},
		});
	} finally {
		store.close();
	}
}

const KEEP = ["claim", "finalize", "trial"];

it("lets the owner of a local trial check and keep it without a hosted sign-in", async () => {
	const app = await fixture();
	expect(await app.admit(...KEEP)).toBe("denied");
	await recordTrial(app);
	app.contacted.mockClear();
	const approved = { approvedContainers: app.digest };
	expect(await app.admit(...KEEP)).toEqual(approved);
	expect(await app.admit("claim", "status", "trial")).toEqual(approved);
	expect(app.contacted).not.toHaveBeenCalled();
	for (const argv of [
		["claim", "finalize", "site"],
		["claim", "finalize"],
		["claim", "open", "trial"],
		["claim", "trial"],
		["claim", "status"],
		["claim", "finalize", "trial", "site"],
		[...KEEP, "--broker", "https://broker.example.com"],
	])
		expect(await app.admit(...argv), argv.join(" ")).toBe("denied");
});

it.each<[string, (app: Fixture) => Promise<void> | void]>([
	["the approval is missing", ({ approval }) => rm(approval)],
	["others can read the approval", ({ approval }) => chmod(approval, 0o644)],
	[
		"another account owns the approval",
		() => {
			const uid = process.getuid?.() ?? 0;
			vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
		},
	],
	[
		"the default home is a different one",
		async (app) => {
			app.env.HOBO_HOME = join(app.root, "other");
			await mkdir(app.env.HOBO_HOME, { mode: 0o700 });
		},
	],
	[
		"a cloud target is selected",
		({ env }) => {
			env.HOBO_CAMP = "hosted";
		},
	],
])("keeps the sign-in for keeping a trial when %s", async (_, change) => {
	const app = await fixture();
	await recordTrial(app);
	await change(app);
	expect(await app.admit(...KEEP, "--home", app.hoboHome)).toBe("denied");
});

it.each<[string, (app: Fixture) => Promise<void> | void]>([
	["missing", ({ approval }) => rm(approval)],
	["malformed", ({ approval }) => writeFile(approval, "{}")],
	[
		"written for another project",
		({ approval, policy }) =>
			writeFile(approval, policy.replace(/"projectDir":"[^"]+/u, "$&-other")),
	],
	["readable by others", ({ approval }) => chmod(approval, 0o644)],
	[
		"in a folder open to others",
		({ hoboHome }) => chmod(join(hoboHome, "local-containers"), 0o755),
	],
	[
		"a symbolic link",
		async ({ approval, root }) => {
			await rename(approval, join(root, "elsewhere.json"));
			await symlink(join(root, "elsewhere.json"), approval);
		},
	],
	[
		"in a linked folder",
		async ({ hoboHome, root }) => {
			const folder = join(hoboHome, "local-containers");
			await rename(folder, join(root, "elsewhere"));
			await symlink(join(root, "elsewhere"), folder);
		},
	],
	[
		"owned by another account",
		() => {
			const owner = process.getuid?.() ?? 0;
			vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
		},
	],
])("keeps the sign-in when the approval is %s", async (_case, change) => {
	const app = await fixture();
	await change(app);
	for (const verb of ["up", "down"])
		expect(await app.admit(verb)).toBe("denied");
	expect(app.contacted).toHaveBeenCalledTimes(2);
});

it.each<[string, string[]]>([
	["--broker", ["--broker", "https://broker.example"]],
	["--broker-uri", ["--broker-uri", "https://broker.example"]],
	["--camp", ["--camp", "production"]],
	["--budget", ["--budget", "team"]],
	["--mode", ["--mode", "complete"]],
	["--to", ["--to", "production"]],
	["--rollback", ["--rollback"]],
	["--region", ["--region", "eu-west-1"]],
	["--rotate-access", ["--rotate-access"]],
	["--temporary", ["--temporary"]],
])("keeps the sign-in for up %s", async (_flag, argv) => {
	const app = await fixture();
	expect(await app.admit("up", ...argv)).toBe("denied");
	expect(app.contacted).toHaveBeenCalled();
});

it.each([
	"CLOUDFLARE_ACCOUNT_ID",
	"CLOUDFLARE_API_TOKEN",
	"HOBO_BROKER",
	"HOBO_BROKER_URI",
	"HOBO_CAMP",
	"HOBO_PULUMI_LIVE",
	"VERCEL_TOKEN",
])("keeps the sign-in when %s is set", async (name) => {
	const app = await fixture();
	app.env[name] = "https://target.example";
	for (const verb of ["up", "down"])
		expect(await app.admit(verb)).toBe("denied");
});

it.each<[string, (app: Fixture) => Promise<void> | void]>([
	["a broker profile", (app) => selectBroker(app, "https://broker.example")],
	["an invalid broker", (app) => selectBroker(app, "broker")],
	[
		"an unreadable profile",
		({ hoboHome }) => writeFile(join(hoboHome, "profile.json"), "{"),
	],
	[
		"a recorded Yard deployment",
		async ({ hoboHome, projectDir }) => {
			const store = createRuntimeLocalEventStore({
				dataDir: join(hoboHome, "runtime"),
			});
			await store.append(
				`deployment:${deploymentIdFor(projectDir)}`,
				[
					{
						type: "deployment.Requested",
						schemaVersion: 1,
						data: { config: {} },
						correlationId: "sample",
						causationId: "sample",
						tenant: "sample",
					},
				],
				{
					expectedSeq: 0,
					tenant: "sample",
					actor: { kind: "user", id: "user:sample" },
				},
			);
			store.close();
		},
	],
	[
		"an unreadable local receipt",
		async ({ projectDir }) => {
			await mkdir(join(projectDir, ".hobo"));
			await writeFile(join(projectDir, ".hobo/local-deployment.json"), "{");
		},
	],
	[
		"a damaged deployment store",
		async ({ hoboHome }) => {
			await mkdir(join(hoboHome, "runtime"));
			await writeFile(
				join(hoboHome, "runtime/eventstore.sqlite"),
				"damaged".repeat(200),
			);
		},
	],
])("keeps the sign-in for %s", async (_case, change) => {
	const app = await fixture();
	await change(app);
	for (const verb of ["up", "down"])
		expect(await app.admit(verb)).toBe("denied");
});

it("keeps the sign-in while the project still has a rented server", async () => {
	const app = await fixture();
	await appendServerEvent(
		{ home: app.hoboHome, projectDir: app.projectDir },
		{ type: "server.Held", data: {} as ServerHold },
	);
	for (const verb of ["up", "down"] as const)
		expect(await app.admit(verb)).toBe("denied");
});

it("keeps the sign-in when an issuer is configured", async () => {
	const app = await fixture();
	app.env.HOBO_OIDC_ISSUER = "https://issuer.example";
	app.env.HOBO_OIDC_CLIENT_ID = "hobo";
	app.env.HOBO_OIDC_AUDIENCE = "hobo";
	expect(await app.admit("up")).toBe("denied");
});

it("finds the approval in the home that an interrupted start used", async () => {
	const app = await fixture();
	const started = join(app.root, "started");
	await rename(app.hoboHome, started);
	expect(await app.admit("down")).toBe("denied");
	await mkdir(join(app.projectDir, ".hobo"));
	await writeFile(
		join(app.projectDir, ".hobo/local-container-home.json"),
		JSON.stringify(started),
	);
	expect(await app.admit("down")).toEqual({ approvedContainers: app.digest });
});

async function recordRunning(app: Fixture, componentHost = "oci") {
	const receipt = join(app.projectDir, ".hobo/local-deployment.json");
	await writeFile(
		receipt,
		JSON.stringify({
			schemaVersion: "hobo.local-deployment/v1",
			projectDir: app.projectDir,
			hoboHome: app.hoboHome,
			pid: process.pid,
			controlUrl: "http://127.0.0.1:1/lease/sample",
			leaseId: "sample",
			componentHost,
		}),
	);
	return receipt;
}

it("stops a running deployment without a sign-in only when it is containers", async () => {
	const app = await fixture();
	await mkdir(join(app.projectDir, ".hobo"));
	await recordRunning(app);
	expect(await app.admit("down")).toEqual({ approvedContainers: app.digest });
	await recordRunning(app, "local");
	expect(await app.admit("down")).toBe("denied");
});

async function deployAfterCheck(
	app: Fixture,
	deps: Parameters<typeof createBrokerAwareUpCommand>[0],
) {
	const parsed = parseCliRequest(["up"], { cwd: app.projectDir });
	if ("result" in parsed) throw new Error(parsed.result.stderr);
	return createBrokerAwareUpCommand({
		approvedContainers: app.digest,
		persistentLocal: true,
		env: app.env,
		...deps,
	}).run({
		context: {
			cwd: app.projectDir,
			projectDir: app.projectDir,
			identity: null,
			clients: { readApi: "local", runtime: "local" },
		},
		flags: parsed.request.flags,
		args: [],
		verb: "up",
		emitProgress: () => {},
	});
}
const changed = {
	ok: false,
	code: "HOBO_LOCAL_APPROVAL_CHANGED",
	remediation: [
		expect.any(String),
		expect.stringMatching(/delete .*local-containers.[0-9a-f]{64}.json/u),
	],
};

it("refuses a broker selected after the check without contacting it", async () => {
	const app = await fixture();
	const createRemoteClient = vi.fn();
	selectBroker(app, "https://broker.example");
	expect(await deployAfterCheck(app, { createRemoteClient })).toMatchObject(
		changed,
	);
	expect(createRemoteClient).not.toHaveBeenCalled();
});

it("refuses an approval or a Bindle replaced after the check", async () => {
	const app = await fixture();
	initBareMetalYard({ hoboHome: app.hoboHome, componentHost: "local" });
	const startLocalDeployment = vi.fn();
	const secrets = vi.spyOn(containers, "resolveLocalContainerSecrets");
	vi.spyOn(containers, "approvedLocalContainers").mockResolvedValue({
		digest: `sha256:${hash("replacement")}`,
	});
	const image = `sha256:${hash("web")}`;
	for (const definition of [
		bindle("app", (b) => ({
			web: b.container({ image, endpoints: { http: { port: 8080 } } }),
		})),
		bindle("app", (b) => ({ web: b.web() })),
	]) {
		const { name, resources, edges, requirements } = definition;
		await writeFile(
			join(app.projectDir, "src/bindle.mjs"),
			`export default ${JSON.stringify({ name, resources, edges, requirements })};`,
		);
		expect(await deployAfterCheck(app, { startLocalDeployment })).toMatchObject(
			changed,
		);
	}
	expect(secrets).not.toHaveBeenCalled();
	expect(startLocalDeployment).not.toHaveBeenCalled();
});

it("never asks a cluster runtime about approved containers", async () => {
	const app = await fixture();
	initBareMetalYard({ hoboHome: app.hoboHome, componentHost: "local" });
	installRuntime("runtime-oci", app.hoboHome);
	const runtimeHost = vi.fn(() => {
		throw new Error("Reached a cluster runtime");
	});
	const approve = vi.spyOn(containers, "approvedLocalContainers");
	const image = `sha256:${hash("web")}`;
	const place = (localContainersOnly: boolean) =>
		resolveEmbeddedBindlePlacement({
			definition: bindle("app", (b) => ({
				web: b.container({ image, endpoints: { http: { port: 8080 } } }),
			})),
			projectDir: app.projectDir,
			hoboHome: app.hoboHome,
			workloadDigest: `sha256:${hash("inputs")}`,
			localContainersOnly,
			runtimeHost,
		});
	approve.mockResolvedValue({ digest: app.digest });
	expect(await place(false)).toMatchObject({
		outcome: "resolved",
		localContainerDigest: app.digest,
	});
	approve.mockResolvedValue(undefined);
	expect(await place(true)).toMatchObject({ outcome: "rejected" });
	expect(runtimeHost).not.toHaveBeenCalled();
	await place(false);
	expect(runtimeHost).toHaveBeenCalled();
});

it("gives an approved local run no Yard to deploy to or tear down from", async () => {
	const app = await fixture();
	const runtime = createDefaultYardRuntime({ dataDir: join(app.root, "yard") });
	const refresh = vi.fn(async () => {
		throw new Error("Reached a Yard");
	});
	await writeFile(
		join(app.projectDir, "hobo.bindle.json"),
		JSON.stringify({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: { ledger: { type: "data.v1", port: "hobo:database" } },
		}),
	);
	await holdDeployment(
		runtime.store,
		deploymentIdFor(app.projectDir),
		await projectScope(app.projectDir),
	);
	const reaches = async (approved: boolean, ...argv: string[]) => {
		refresh.mockClear();
		await createComposedHoboCli({
			...(approved && { approvedContainers: app.digest }),
			yardRuntime: { ...runtime, registry: { ...runtime.registry, refresh } },
		}).run(argv, { cwd: app.projectDir });
		return refresh.mock.calls.length > 0;
	};
	for (const argv of [["up", "--home", app.hoboHome], ["down"]]) {
		expect(await reaches(false, ...argv), argv[0]).toBe(true);
		expect(await reaches(true, ...argv), argv[0]).toBe(false);
	}
	runtime.store.close?.();
});

async function startedSignedOut() {
	const app = await fixture();
	const runtime = createDefaultYardRuntime({ dataDir: join(app.root, "yard") });
	stores.push(runtime.store);
	vi.stubEnv("HOBO_HOME", app.hoboHome);
	await holdLocalDeployment(app.projectDir, false, true);
	return {
		...app,
		signIn: (subject: string, tenant: string, issuer: string) =>
			persistSession(app.projectDir, {
				...createFixtureSession({ subject, tenant }),
				token: "verified",
				issuer,
			}),
		signOut: () => rm(join(app.projectDir, ".hobo/session.json")),
		run: async (...argv: string[]) => {
			const { stdout } = await createComposedHoboCli({
				yardRuntime: runtime,
			}).run([...argv, "--json"], { cwd: app.projectDir });
			return JSON.parse(stdout.replaceAll(app.projectDir, "<project>"));
		},
		events: () =>
			withLocalStore(app.projectDir, (store, id) =>
				collectStream(store, `deployment:${id}`),
			),
		hidden: () => localDeploymentHidden(app.projectDir),
	};
}
const ISSUER = "https://id.example.com";

it("records the Linux account that starts approved containers signed out", async () => {
	const app = await startedSignedOut();
	expect(foldDeploymentOwnership(await app.events()).holder).toEqual(
		operatingSystemAccount(),
	);
	await holdLocalDeployment(app.projectDir, false, true);
	expect(await app.events()).toHaveLength(1);
	expect(await app.hidden()).toBe(false);

	const running = await recordRunning(app);
	vi.spyOn(process, "getuid").mockReturnValue(4_242);
	expect(await app.hidden()).toBe(true);
	await expect(
		holdLocalDeployment(app.projectDir, false, true),
	).rejects.toThrow("different principal");
	const empty = await startedSignedOut();
	await rm(join(empty.projectDir, ".hobo"), { recursive: true });
	await rm(empty.approval);
	expect(await app.run("down")).toEqual(await empty.run("down"));
	await app.signIn("alice", "acme", ISSUER);
	for (const command of [["up"], ["claim", "alice"]]) {
		const refused = await app.run(...command);
		expect(refused.status, command[0]).toBe("denied");
		expect(JSON.stringify(refused)).not.toContain("signed out");
	}
	await empty.signIn("alice", "acme", ISSUER);
	for (const argv of [["down"], ["down", "--delete"]])
		expect(await app.run(...argv)).toEqual(await empty.run(...argv));
	expect(existsSync(running)).toBe(true);
	expect(await app.events()).toHaveLength(1);
});

it("moves a deployment started signed out to one hosted account", async () => {
	const app = await startedSignedOut();
	expect(await app.run("claim", "alice")).toMatchObject({
		code: "HOBO_CLAIM_SIGN_IN_REQUIRED",
	});
	await app.signIn("alice", "acme", ISSUER);
	expect(await app.admit("up")).toBe("denied");
	for (const argv of [["up"], ["down"], ["down", "--delete"]])
		expect(await app.run(...argv)).toMatchObject({
			status: "denied",
			remediation: [
				expect.stringContaining("hobo claim <account>"),
				expect.anything(),
			],
		});
	expect((await app.run("claim", "bob")).code).toBe(
		"HOBO_CLAIM_SIGN_IN_REQUIRED",
	);
	const receipt = await recordRunning(app);
	await chmod(app.approval, 0o644);
	expect((await app.run("claim", "alice")).code).toBe(
		"HOBO_CLAIM_APPROVAL_REQUIRED",
	);
	await rm(receipt);
	expect(await app.events()).toHaveLength(1);

	expect((await app.run("claim", "alice")).status).toBe("claimed");
	expect(await app.hidden()).toBe(false);
	await holdLocalDeployment(app.projectDir, false, true);
	expect((await app.run("claim", "alice")).status).toBe("already_claimed");
	const claimed = await app.events();
	expect(claimed).toHaveLength(2);

	for (const [subject, tenant, issuer] of [
		["alice", "other", ISSUER],
		["alice", "acme", "https://other.example.com"],
		["bob", "acme", ISSUER],
	] as const) {
		const who = `${subject} ${tenant} ${issuer}`;
		await app.signIn(subject, tenant, issuer);
		expect(await app.hidden(), who).toBe(true);
		await expect(holdLocalDeployment(app.projectDir)).rejects.toThrow(
			"different principal",
		);
		expect((await app.run("up")).code, who).toBe("HOBO_UP_DENIED");
		expect((await app.run("down")).status, who).toBe("not_deployed");
		expect((await app.run("claim", subject)).code, who).toBe(
			"HOBO_CLAIM_DENIED",
		);
	}
	await app.signOut();
	expect(await app.hidden()).toBe(true);
	expect((await app.run("claim", "alice")).code).toBe("HOBO_CLAIM_DENIED");
	expect(await app.events()).toEqual(claimed);
});

it("never matches an account that was recorded without its identity across tenants", async () => {
	const app = await fixture();
	await persistSession(
		app.projectDir,
		createFixtureSession({ subject: "alice", tenant: "acme" }),
	);
	await holdLocalDeployment(app.projectDir);
	await persistSession(app.projectDir, {
		...createFixtureSession({ subject: "alice", tenant: "other" }),
		token: "verified",
		issuer: ISSUER,
	});
	expect(await localDeploymentHidden(app.projectDir)).toBe(true);
	await expect(
		holdLocalDeployment(app.projectDir, false, true),
	).rejects.toThrow("different principal");
});
