import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type CliContext,
	createFixtureSession,
	deploymentIdFor,
	persistSession,
	saveProjectId,
	type YardRuntime,
} from "@hobo/commands";
import { collectStream, holdDeployment } from "@hobo/control-plane";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";
import { createLocalDeploymentDownCommand } from "../src/local-deployment.js";
import {
	holdLocalDeployment,
	localDeploymentHidden,
	openLocalDeploymentEvents,
	projectScope,
	withLocalStore,
} from "../src/project-ownership.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function project(shared?: YardRuntime) {
	const root = await mkdtemp(path.join(tmpdir(), "hobo-owner-"));
	const cwd = path.join(root, "shop");
	await mkdir(cwd);
	await writeFile(
		path.join(cwd, "hobo.bindle.json"),
		JSON.stringify({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: { sessions: { type: "data.v1", port: "kv" } },
		}),
	);
	const runtime = shared ?? createDefaultYardRuntime();
	const cli = createComposedHoboCli({ yardRuntime: runtime });
	if (!shared)
		cleanups.push(() => (runtime.store as RuntimeLocalEventStore).close());
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	return {
		cwd,
		runtime,
		signIn: (subject?: string) =>
			persistSession(cwd, createFixtureSession(subject ? { subject } : {})),
		signInFrom: (issuer: string) =>
			persistSession(cwd, {
				...createFixtureSession({ subject: "alice" }),
				issuer,
			}),
		run: async (...args: string[]) => {
			const { stdout } = await cli.run([...args, "--json"], { cwd });
			return JSON.parse(
				stdout
					.replaceAll(cwd, "<project>")
					.replaceAll(deploymentIdFor(cwd), "<deployment>"),
			);
		},
		recorded: async () =>
			(await collectStream(runtime.store, `deployment:${deploymentIdFor(cwd)}`))
				.length,
	};
}

describe("a deployment another account owns", () => {
	it.each([
		["inspect"],
		["inspect", "graph"],
		["status"],
		["attest"],
		["drift"],
		["erase", "someone"],
		["down"],
		["down", "--recovery", "sessions=waiver:test data"],
		["down", "--what-if"],
		["claim", "status"],
		["claim", "open", "item"],
		["claim", "finalize", "item"],
	])(
		"gives `hobo %s %s` the answer for a deployment that does not exist",
		async (...args) => {
			const command = args.filter((arg) => arg !== undefined);
			const absent = await project();
			await absent.signIn("bob");
			const owned = await project();
			await owned.signIn("alice");
			expect((await owned.run("up")).status).toBe("deployed");
			const recorded = await owned.recorded();

			await owned.signIn("bob");
			expect(await owned.run(...command)).toEqual(await absent.run(...command));
			await owned.signIn();
			await absent.signIn();
			expect(await owned.run(...command)).toEqual(await absent.run(...command));
			expect(await owned.recorded()).toBe(recorded);

			await owned.signIn("alice");
			expect((await owned.run("inspect")).status).toBe("deployed");
		},
	);

	it.each([["up"], ["up", "--what-if"], ["import"], ["claim", "bob"]])(
		"refuses `hobo %s %s` without naming the owner or its resources",
		async (...args) => {
			const command = args.filter((arg) => arg !== undefined);
			const owned = await project();
			await owned.signIn("alice");
			await owned.run("up");
			const recorded = await owned.recorded();
			await owned.signIn("bob");
			const refused = await owned.run(...command);
			expect(refused).toMatchObject({ ok: false, status: "denied" });
			expect(JSON.stringify(refused)).not.toMatch(/alice|sessions|"deployed"/u);
			expect(await owned.recorded()).toBe(recorded);
		},
	);

	it("tells a signed-in account how to take over a deployment started signed out", async () => {
		const p = await project();
		await p.signIn();
		await p.run("up");
		await p.signIn("alice");
		const refused = await p.run("up");
		expect(refused.code).toBe("HOBO_UP_DENIED");
		expect(refused.remediation[0]).toContain("hobo claim");
		expect((await p.run("claim", "alice")).status).toBe("claimed");
		expect((await p.run("up")).status).toBe("deployed");
		expect((await p.run("up", "--anonymous")).code).toBe("HOBO_UP_DENIED");
	});

	it("names the command that repairs an import without resource ids", async () => {
		const p = await project();
		await p.signIn("alice");
		const { tenant, principal } = createFixtureSession({ subject: "alice" });
		const deploymentId = deploymentIdFor(p.cwd);
		await p.runtime.store.append(
			`deployment:${deploymentId}`,
			[
				{
					type: "resource.Adopted",
					data: { deploymentId, resource: "sessions" },
				},
			],
			{ expectedSeq: 0, tenant, actor: principal },
		);
		expect(JSON.stringify(await p.run("inspect"))).toContain(
			"Run `hobo import` again",
		);
		for (const command of [["up"], ["down"], ["claim", "acme"], ["attest"]]) {
			const refused = await p.run(...command);
			expect(refused.code, command.join(" ")).toBe("HOBO_IMPORT_INCOMPLETE");
			expect(refused.remediation[0]).toContain("hobo import");
		}
	});

	it("reports the real state when a stopped local deployment is claimed", async () => {
		const p = await project();
		await p.signIn("alice");
		await holdLocalDeployment(p.cwd);
		const claim = await p.run("claim", "acme");
		expect(claim).toMatchObject({
			status: "claimed",
			data: { deploymentStatus: "not_deployed" },
		});
	});

	it("says so when a claim covers only the local deployment", async () => {
		const p = await project();
		await p.signIn("bob");
		await p.run("up");
		await p.signIn("alice");
		await withLocalStore(p.cwd, async (store, id) =>
			holdDeployment(store, id, await projectScope(p.cwd)),
		);
		const claim = await p.run("claim", "acme");
		expect(claim.status).toBe("claimed");
		expect(claim.message).toContain("local deployment only");
		await p.signIn("acme");
		await p.run("claim", "acme");
		expect((await p.run("up")).code).toBe("HOBO_UP_DENIED");
	});

	it("explains a deployment started signed out in another tenant", async () => {
		const p = await project();
		await p.signIn();
		await p.run("up");
		await persistSession(
			p.cwd,
			createFixtureSession({ subject: "alice", tenant: "other" }),
		);
		const claim = await p.run("claim", "alice");
		expect(claim.code).toBe("HOBO_CLAIM_NO_DEPLOYMENT");
		expect(claim.remediation[0]).toContain("hobo login --logout");
	});

	it("does not let a claim take an unheld local deployment from the Yard owner", async () => {
		const p = await project();
		await p.signIn("alice");
		await p.run("up");
		openLocalDeploymentEvents(p.cwd).close();
		await p.signIn("bob");
		expect((await p.run("claim", "bob")).status).toBe("denied");
		await p.signIn("alice");
		expect(await localDeploymentHidden(p.cwd)).toBe(false);
	});

	it("refuses cloud teardown of a folder-named deployment without disclosing its resources to another account", async () => {
		const p = await project();
		await p.signIn("alice");
		const scope = await projectScope(p.cwd);
		const stream = "deployment:shop";
		const { store } = p.runtime;
		expect(await holdDeployment(store, "shop", scope)).toBe("held");
		await store.append(
			stream,
			[
				{
					type: "deployment.Imported",
					data: {
						deploymentId: "shop",
						bindleHash: `sha256:${"0".repeat(64)}`,
						resources: ["sessions"],
					},
				},
			],
			{ expectedSeq: 1, tenant: scope.tenant, actor: scope.actor },
		);
		const before = await collectStream(store, stream);
		expect(await p.run("down")).toMatchObject({
			ok: false,
			code: "HOBO_PROJECT_ID_MISSING",
			data: { recordedAs: "shop", resources: ["sessions"] },
		});
		await p.signIn("bob");
		const refused = await p.run("down");
		expect(refused.ok).toBe(false);
		expect(JSON.stringify(refused)).not.toContain("sessions");
		expect(await collectStream(store, stream)).toEqual(before);
		expect(await p.recorded()).toBe(0);
	});

	it("gives a budgeted `hobo down` the same warning for a hidden and an absent deployment", async () => {
		const owned = await project();
		await owned.signIn("alice");
		await owned.run("up");
		await owned.signIn("bob");
		const absent = await project();
		await absent.signIn("bob");
		const down = async (p: typeof owned) => {
			const result = await createLocalDeploymentDownCommand(
				p.runtime.store,
				undefined,
				undefined,
				undefined,
				{ hostingBudgetRequired: true },
			).run({
				context: { cwd: p.cwd, projectDir: p.cwd } as CliContext,
				flags: {} as never,
				args: [],
				verb: "down",
				emitProgress: () => {},
			});
			return JSON.stringify(result).replaceAll(
				deploymentIdFor(p.cwd),
				"<deployment>",
			);
		};
		expect(await down(owned)).toContain("needs-human");
		expect(await down(owned)).toBe(await down(absent));
	});

	it("refuses `hobo down --delete` to another account without naming what exists", async () => {
		const owned = await project();
		await owned.signIn("alice");
		await owned.run("up");
		await owned.signIn("bob");
		const absent = await project();
		await absent.signIn("bob");
		const run = vi.fn(async () => "");
		const deletion = async (p: typeof owned) => {
			const result = await createLocalDeploymentDownCommand(
				p.runtime.store,
				undefined,
				undefined,
				undefined,
				undefined,
				{
					run,
					terminal: {
						interactive: true,
						write: () => undefined,
						question: async () => "",
					},
				},
			).run({
				context: { cwd: p.cwd, projectDir: p.cwd } as CliContext,
				flags: { delete: true } as never,
				args: [],
				verb: "down",
				emitProgress: () => {},
			});
			return JSON.stringify(result).replaceAll(
				deploymentIdFor(p.cwd),
				"<deployment>",
			);
		};
		expect(await deletion(owned)).toContain("HOBO_LOCAL_DELETE_UNAVAILABLE");
		expect(await deletion(owned)).toBe(await deletion(absent));
		expect(run).not.toHaveBeenCalled();
	});

	it("moves every command to the new owner when they accept a claim", async () => {
		const p = await project();
		await p.signIn("alice");
		await p.run("up");
		await p.run("claim", "acme");
		expect((await p.run("up")).status).toBe("deployed");
		await p.signIn("acme");
		expect((await p.run("up")).status).toBe("denied");
		expect((await p.run("inspect")).status).toBe("no_history");

		await p.run("claim", "acme");
		expect((await p.run("up")).status).toBe("deployed");
		expect((await p.run("inspect")).status).toBe("deployed");
		await p.signIn("alice");
		expect((await p.run("up")).status).toBe("denied");
		expect((await p.run("down")).status).toBe("not_deployed");
		await p.signIn("acme");
		expect(
			(await p.run("down", "--recovery", "sessions=waiver:test data")).status,
		).toBe("destroyed");
	});
});

describe("an account whose sign-in names its issuer", () => {
	it("can see, redeploy, claim and stop what it deployed", async () => {
		const p = await project();
		await p.signInFrom("https://id.example.test");
		expect((await p.run("up")).status).toBe("deployed");
		expect((await p.run("inspect")).status).toBe("deployed");
		expect((await p.run("up")).status).toBe("deployed");
		expect((await p.run("claim", "alice")).status).toBe("claimed");
		expect((await p.run("down")).code).toBe("HOBO_TEARDOWN_EVIDENCE_MISSING");
		expect(
			await p.run("down", "--recovery", "sessions=waiver:test data"),
		).toMatchObject({ status: "destroyed", data: { destroyed: ["sessions"] } });
	});

	it.each([
		["another issuer", "https://other.example.test"],
		["no issuer", undefined],
	])("is not the same name from %s", async (_, issuer) => {
		const p = await project();
		await p.signInFrom("https://id.example.test");
		await p.run("up");
		const recorded = await p.recorded();
		await (issuer ? p.signInFrom(issuer) : p.signIn("alice"));
		expect((await p.run("up")).status).toBe("denied");
		expect(
			(await p.run("down", "--recovery", "sessions=waiver:test data")).status,
		).toBe("not_deployed");
		expect(await p.recorded()).toBe(recorded);
	});

	it("keeps a deployment it made before sign-ins named an issuer", async () => {
		const p = await project();
		await p.signIn("alice");
		await p.run("up");
		await holdLocalDeployment(p.cwd);
		await p.signInFrom("https://id.example.test");
		expect(await localDeploymentHidden(p.cwd)).toBe(false);
		expect(
			await p.run("down", "--recovery", "sessions=waiver:test data"),
		).toMatchObject({ status: "destroyed" });
	});

	it("keeps its local deployment", async () => {
		const p = await project();
		await p.signInFrom("https://id.example.test");
		await holdLocalDeployment(p.cwd);
		expect(await localDeploymentHidden(p.cwd)).toBe(false);
		await p.signInFrom("https://other.example.test");
		expect(await localDeploymentHidden(p.cwd)).toBe(true);
	});
});

describe.runIf(process.platform !== "win32")("the local project state", () => {
	it("closes an existing installation to other accounts on this computer", async () => {
		const p = await project();
		const state = path.join(p.cwd, ".hobo");
		const events = path.join(state, "local-deployment-events");
		const earlier = createRuntimeLocalEventStore({ dataDir: events });
		cleanups.push(() => earlier.close());
		await chmod(state, 0o755);
		await chmod(events, 0o755);
		const names = await readdir(events);
		expect(names).toHaveLength(3);
		const files = names.map((name) => path.join(events, name));
		for (const file of files) await chmod(file, 0o644);

		openLocalDeploymentEvents(p.cwd).close();

		for (const entry of [state, events, ...files])
			expect((await stat(entry)).mode & 0o077, entry).toBe(0);
	});

	it.runIf(process.getuid?.() !== 0)(
		"names the deploying account to an account that cannot open it",
		async () => {
			const p = await project();
			saveProjectId(p.cwd);
			openLocalDeploymentEvents(p.cwd).close();
			const state = path.join(p.cwd, ".hobo");
			await chmod(state, 0);
			try {
				for (const command of [["status"], ["up"], ["down"], ["claim", "acme"]])
					expect(await p.run(...command), command[0]).toMatchObject({
						ok: false,
						code: "HOBO_LOCAL_DEPLOYMENT_ACCESS_DENIED",
					});
			} finally {
				await chmod(state, 0o700);
			}
		},
	);
});

describe("who holds a local deployment", () => {
	const refused = "belongs to a different principal";

	it("is the first signed-in account to start it, for that project alone", async () => {
		const first = await project();
		await first.signIn();
		await holdLocalDeployment(first.cwd);
		await first.signIn("alice");
		await holdLocalDeployment(first.cwd, true);
		await first.signIn("bob");
		await holdLocalDeployment(first.cwd);

		await first.signIn("alice");
		expect(await localDeploymentHidden(first.cwd)).toBe(true);
		await expect(holdLocalDeployment(first.cwd)).rejects.toThrow(refused);
		await expect(holdLocalDeployment(first.cwd, true)).rejects.toThrow(refused);
		await first.signIn();
		await expect(holdLocalDeployment(first.cwd)).rejects.toThrow(refused);

		const sameName = await project();
		await sameName.signIn("alice");
		await holdLocalDeployment(sameName.cwd);
	});

	it("is no one for a session that does not name its issuer", async () => {
		const p = await project();
		await persistSession(p.cwd, {
			...createFixtureSession({ subject: "alice" }),
			token: "verified",
		});
		for (const command of [["up"], ["down"], ["claim", "alice"]])
			expect((await p.run(...command)).code, command.join(" ")).toBe(
				"HOBO_PROJECT_SESSION_INVALID",
			);
		await expect(holdLocalDeployment(p.cwd)).rejects.toThrow("saved sign-in");
		expect(await p.recorded()).toBe(0);
		await writeFile(path.join(p.cwd, ".hobo/session.json"), "{");
		expect((await p.run("up")).code).toBe("HOBO_PROJECT_SESSION_INVALID");
	});

	it("stays with a project folder that is renamed", async () => {
		const p = await project();
		await p.signIn("alice");
		await holdLocalDeployment(p.cwd);
		await p.signIn("bob");
		const renamed = `${p.cwd}-renamed`;
		await rename(p.cwd, renamed);
		expect(await localDeploymentHidden(renamed)).toBe(true);
	});

	it("is recorded with the project, so another HoBo home sees the same holder", async () => {
		const p = await project();
		await p.signIn("alice");
		await holdLocalDeployment(p.cwd);
		await p.signIn("bob");
		const other = createDefaultYardRuntime();
		cleanups.push(() => (other.store as RuntimeLocalEventStore).close());
		const { stdout } = await createComposedHoboCli({
			yardRuntime: other,
			requireRealExecution: true,
		}).run(["up", "--json"], { cwd: p.cwd });
		expect(JSON.parse(stdout).code).toBe("HOBO_UP_DENIED");
	});

	it("changes only when a claim is accepted", async () => {
		const p = await project();
		await p.signIn("alice");
		await holdLocalDeployment(p.cwd);
		await p.signIn("bob");
		expect((await p.run("claim", "bob")).status).toBe("denied");
		await p.signIn("alice");
		expect((await p.run("claim", "acme")).status).toBe("claimed");
		await holdLocalDeployment(p.cwd);
		await p.signIn("acme");
		expect(await localDeploymentHidden(p.cwd)).toBe(true);
		expect((await p.run("claim", "acme")).status).toBe("claimed");
		await holdLocalDeployment(p.cwd);
		await p.signIn("alice");
		expect(await localDeploymentHidden(p.cwd)).toBe(true);
	});

	it("is not recorded by a claim for an unusable account", async () => {
		const p = await project();
		openLocalDeploymentEvents(p.cwd).close();
		await p.signIn("bob");
		expect((await p.run("claim", "a b")).code).toBe(
			"HOBO_CLAIM_INVALID_ACCOUNT",
		);
		await p.signIn("alice");
		expect(await localDeploymentHidden(p.cwd)).toBe(false);
	});

	it("can be erased, and a claim shows nothing from a namesake project", async () => {
		const shared = await project();
		await shared.signIn("alice");
		await shared.run("up");
		const namesake = await project(shared.runtime);
		await namesake.signIn("bob");
		await holdLocalDeployment(namesake.cwd);
		expect((await namesake.run("erase", "someone")).status).toBe(
			"erasure_requested",
		);
		expect((await namesake.run("erase", "someone")).status).toBe(
			"already_erased",
		);
		const claim = await namesake.run("claim", "carol");
		expect(claim.status).toBe("claimed");
		expect(claim.data.resources).toEqual({});
	});
});
