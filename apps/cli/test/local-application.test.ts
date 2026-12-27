import { randomBytes } from "node:crypto";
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

import { createFixtureSession, persistSession } from "@hobo/commands";
import { assert, expect, it, type TestContext, vi } from "vitest";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonObject,
} from "../src/json.js";
import {
	conditionOf,
	openLocalApplication,
	ownerSignIn,
} from "../src/local-application.js";
import {
	containerProjectIdentity,
	fingerprint,
} from "../src/local-container-plan.js";
import { withContainerLifecycle } from "../src/local-containers.js";
import { holdLocalDeployment } from "../src/project-ownership.js";
import {
	createServeControlCommand,
	startControlServer,
} from "../src/serve-control-command.js";
import { parsedInput } from "./support/parsed-input.js";

const header = "x-hobo-operations-session";
const names = ["db", "web"];
const revision = "a".repeat(40);
const isolation = {
	host: {
		Privileged: false,
		PublishAllPorts: false,
		ReadonlyRootfs: false,
		NetworkMode: "none",
		PidMode: "",
		IpcMode: "private",
		UTSMode: "",
		UsernsMode: "",
		CgroupnsMode: "private",
		CapAdd: null,
		CapDrop: null,
		SecurityOpt: null,
		Devices: null,
		PortBindings: {},
		VolumesFrom: null,
		Sysctls: null,
		MaskedPaths: [],
		ReadonlyPaths: [],
		GroupAdd: null,
	},
	networking: { Ports: {}, Networks: {} },
	mounts: [],
	user: "",
};
const observerModule = `
import { readFileSync } from "node:fs";
export function localObserver({ scope, confirmedByOwner }) {
	return {
		clock: { now: () => new Date().toISOString() },
		async observe() {
			const services = JSON.parse(readFileSync(new URL("services.json", import.meta.url), "utf8"));
			const stopped = services.every(({ state }) => state === "stopped");
			const observedAtMs = Date.now();
			return {
				scope, name: "Sample", revision: "${revision}", evidenceRef: "sample-" + observedAtMs, observedAtMs,
				install: stopped ? "stopped" : "complete",
				reachability: stopped ? "unreachable" : "reachable",
				ownerAccess: confirmedByOwner ? "confirmed" : "unknown",
				model: confirmedByOwner ? "owner-confirmed" : "unknown",
				tls: "loopback-only", address: "http://127.0.0.1:4312", services, logs: [], guides: [],
			};
		},
	};
}`;
const bindle = `export default { name: "sample", resources: { db: {}, web: {} }, edges: [] };`;

async function deployment(
	{ onTestFinished }: TestContext,
	credentials: JsonObject = { secrets: {} },
) {
	const root = await mkdtemp(join(tmpdir(), "hobo-local-application-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const projectDir = join(root, "project");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(join(projectDir, "src"), { recursive: true });
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	const images = Object.fromEntries(
		names.map((name) => [name, `sha256:${fingerprint(name)}`]),
	);
	const approval = JSON.stringify({
		schemaVersion: "hobo.local-containers/v1",
		projectDir,
		composeSha256: "f".repeat(64),
		images,
		assets: {},
		files: {},
		...credentials,
	});
	const { id, projectName } = containerProjectIdentity(projectDir);
	const approvalFile = join(approvals, `${id}.json`);
	const members = names.map((name) => ({
		id: fingerprint(name),
		name,
		image: images[name],
		approval: `sha256:${fingerprint(approval)}`,
		state: {
			Status: "running",
			Health: { Status: "healthy" },
			StartedAt: "0",
		},
	}));
	const world = {
		members,
		changes: [] as string[],
		drifted: false,
		failStart: false,
		starts: 0,
	};
	const report = () =>
		writeFile(
			join(projectDir, "services.json"),
			JSON.stringify(
				names.map((name) => {
					const state = world.members.find(
						(member) => member.name === name,
					)?.state;
					return {
						name,
						dependsOn: [],
						state:
							state?.Status === "running" ? state.Health.Status : "stopped",
					};
				}),
			),
		);
	const set = async (
		chosen: readonly string[],
		Status: string,
		Health: string,
	) => {
		world.starts++;
		world.members = world.members.map((member) =>
			chosen.includes(member.name)
				? {
						...member,
						state: {
							Status,
							Health: { Status: Health },
							StartedAt: new Date(Date.now() + world.starts).toISOString(),
						},
					}
				: member,
		);
		await report();
	};
	const run = async (args: readonly string[]) => {
		if (args[0] === "info") return "/engine";
		if (args[0] === "ps") return world.members.map(({ id }) => id).join("\n");
		if (args[0] === "inspect")
			return world.members
				.map((member) => JSON.stringify({ ...member, isolation }))
				.join("\n");
		assert.deepEqual(args.slice(0, 3), [
			"compose",
			"--project-name",
			projectName,
		]);
		world.changes.push(args.slice(3).join(" "));
		if (args[3] === "stop") await set(names, "exited", "unhealthy");
		if (args[3] === "restart") await set(args.slice(7), "running", "starting");
		if (args[3] === "start") {
			if (world.failStart) throw new Error("Engine lost");
			await set(
				world.members
					.filter(
						({ state }) =>
							state.Status !== "running" || state.Health.Status !== "healthy",
					)
					.map(({ name }) => name),
				"running",
				"healthy",
			);
		}
		return "";
	};
	await Promise.all([
		report(),
		writeFile(approvalFile, approval, { mode: 0o600 }),
		writeFile(join(projectDir, "observer.mjs"), observerModule),
		writeFile(join(projectDir, "src/bindle.js"), bindle),
		writeFile(
			join(projectDir, "package.json"),
			JSON.stringify({
				type: "module",
				exports: { "./application": "./observer.mjs" },
			}),
		),
	]);
	const reports: string[] = [];
	const input = {
		projectDir,
		hoboHome,
		ownerPresent: true,
		report: (line: string) => reports.push(line),
	};
	const drift = async () => {
		if (world.drifted) throw new Error("Drift");
	};
	return {
		drift,
		id,
		reports,
		world,
		run,
		set,
		input,
		approvalFile,
		projectName,
	};
}
type Deployment = Awaited<ReturnType<typeof deployment>>;

async function serve(
	{ onTestFinished }: TestContext,
	{ drift, input, run }: Deployment,
) {
	const local = await openLocalApplication(input, run, drift);
	assert(local);
	const server = await startControlServer(
		{ hoboHome: input.hoboHome, host: "127.0.0.1", port: 0 },
		{ operations: local.operations },
	);
	const close = async () => {
		await server.close();
		await local.close();
	};
	let open = true;
	const stop = async () => {
		if (open) await close();
		open = false;
	};
	onTestFinished(stop);
	const post = (path: string, body: JsonObject, session = "") =>
		fetch(server.url + path, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[header]: session,
			},
			body: JSON.stringify(body),
		});
	const invitation = local.invitation(server.port);
	const code = invitation.split("#")[1] ?? "";
	return { server, stop, post, invitation, code };
}
type Served = Awaited<ReturnType<typeof serve>>;

async function signIn({ code, post }: Served) {
	const reply = await post("/operations/sign-in", { code });
	expect(reply.status).toBeLessThan(300);
	const { session } = parseJsonObject(await reply.text());
	assert(isJsonString(session));
	return session;
}
const request = (served: Served, session: string, body: JsonObject) =>
	served.post("/v1/operations", body, session);
async function command(served: Served, session: string, body: JsonObject) {
	const reply = await request(served, session, body);
	return parseJsonObject(await reply.text());
}
async function seen({ server }: Served, session: string) {
	const reply = await fetch(`${server.url}/v1/operations`, {
		method: "POST",
		headers: {
			accept: "text/html",
			"content-type": "application/json",
			[header]: session,
		},
		body: JSON.stringify({ intent: "diagnose" }),
	});
	const data = /data-observation="([^"]*)"/u.exec(await reply.text())?.[1];
	return parseJsonObject((data ?? "{}").replaceAll("&quot;", '"'));
}
async function change(
	served: Served,
	session: string,
	action: string,
	validMs = 240_000,
) {
	const proposed = await command(served, session, {
		intent: "propose",
		request: {
			action,
			target: revision,
			budgetMicros: 0,
			expiresAtMs: Date.now() + validMs,
		},
	});
	const { approval } = proposed;
	assert(isJsonObject(approval), JSON.stringify(proposed));
	const { plan } = approval;
	assert(isJsonObject(plan) && isJsonString(plan.operationId));
	const { operationId } = plan;
	const approve = await command(served, session, {
		intent: "approve",
		approval,
	});
	const execute = () =>
		command(served, session, { intent: "execute", operationId });
	return { approve, execute, operationId };
}

it("invites the owner once and refuses every other browser", async (ctx) => {
	const served = await serve(ctx, await deployment(ctx));
	const status = { intent: "status" };
	expect((await request(served, "", status)).status).toBe(403);
	expect(
		(await served.post("/operations/sign-in", { code: "A".repeat(43) })).status,
	).toBe(403);
	const session = await signIn(served);
	expect((await request(served, session, status)).status).toBe(200);
	expect(
		(await served.post("/operations/sign-in", { code: served.code })).status,
	).toBe(403);
	expect((await request(served, "", status)).status).toBe(403);
});

it("does not let one owner's session open another owner's deployment", async (ctx) => {
	const [first, second] = [
		await serve(ctx, await deployment(ctx)),
		await serve(ctx, await deployment(ctx)),
	];
	const forged = await signIn(first);
	expect((await request(second, forged, { intent: "status" })).status).toBe(
		403,
	);
	expect(
		(await second.post("/operations/sign-in", { code: first.code })).status,
	).toBe(403);
});

it("closes the page to an account that does not own the deployment", async (ctx) => {
	const sample = await deployment(ctx);
	const { projectDir } = sample.input;
	const signInAs = (subject: string) =>
		persistSession(projectDir, createFixtureSession({ subject }));
	await signInAs("alice");
	await holdLocalDeployment(projectDir);
	const served = await serve(ctx, sample);
	const session = await signIn(served);
	const status = { intent: "status" };
	expect((await request(served, session, status)).status).toBe(200);

	await signInAs("bob");
	expect((await request(served, session, status)).status).toBe(403);
	expect(
		await openLocalApplication(sample.input, sample.run, sample.drift),
	).toBeUndefined();

	await signInAs("alice");
	expect((await request(served, session, status)).status).toBe(200);
});

it("hands the sign-in value once to the owner's session and to nobody else", async (ctx) => {
	const sample = await deployment(ctx, {
		secrets: { TOKEN: "hex" },
		accessSecret: "TOKEN",
	});
	const { hoboHome, projectDir } = sample.input;
	const signInAs = (subject: string) =>
		persistSession(projectDir, createFixtureSession({ subject }));
	await signInAs("alice");
	await holdLocalDeployment(projectDir);
	const value = randomBytes(32).toString("hex");
	const entry = `HOBO_${sample.id.slice(0, 16).toUpperCase()}_TOKEN`;
	const served = await serve(ctx, {
		...sample,
		input: {
			...sample.input,
			ownerEntries: () => ({
				read: async (name) => (name === entry ? value : undefined),
				write: async () => {},
			}),
		},
	});
	const session = await signIn(served);
	const access = async (body: JsonObject, given = session) => {
		const reply = await served.post("/v1/operations/access", body, given);
		return { status: reply.status, text: await reply.text() };
	};
	const { handoffId } = parseJsonObject(
		(await access({ intent: "offer" })).text,
	);
	assert(isJsonString(handoffId));
	const redeem = { intent: "redeem", handoffId };
	expect((await access(redeem, "")).status).toBe(403);
	await signInAs("bob");
	for (const body of [{ intent: "offer" }, redeem])
		expect(await access(body)).toEqual({
			status: 403,
			text: '{"status":"denied","reason":"resource_access"}',
		});
	await signInAs("alice");
	expect(parseJsonObject((await access(redeem)).text)).toEqual({
		status: "revealed",
		origin: "http://127.0.0.1:4312",
		value,
	});
	expect((await access(redeem)).status).toBe(409);
	const report = await served.post(
		"/v1/operations/report",
		{ intent: "preview" },
		session,
	);
	expect(report.status).toBe(200);
	expect(await report.text()).not.toContain(value);
	await served.stop();
	const files = await readdir(hoboHome, {
		recursive: true,
		withFileTypes: true,
	});
	for (const file of files.filter((entry) => entry.isFile()))
		expect(
			(await readFile(join(file.parentPath, file.name))).includes(value),
		).toBe(false);
	expect(sample.reports.join()).not.toContain(value);
});

it("prints no sign-in link without an owner's terminal, and expires the link", async (ctx) => {
	const { input, run } = await deployment(ctx);
	const local = await openLocalApplication(
		{ ...input, ownerPresent: false },
		run,
	);
	expect(local?.invitation(8790)).toContain("in your own terminal");
	expect(local?.invitation(8790)).not.toContain("#");
	await local?.close();
	let now = 0;
	const late = ownerSignIn(true, () => now);
	const code = late.invitation(1).split("#")[1] ?? "";
	now = 600_000;
	expect(await late.redeem(code)).toBeUndefined();
});

it("pauses and resumes the approved containers, and repeats neither change", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const pause = await change(served, session, "pause");
	expect(pause.approve.status).toBe("approved");
	expect(fixture.world.changes).toEqual([]);
	expect((await pause.execute()).status).toBe("recovered");
	expect((await pause.execute()).status).toBe("recovered");
	expect(fixture.world.changes).toEqual(["stop --timeout 10"]);
	expect(
		(await command(served, session, { intent: "status" })).fact,
	).toMatchObject({ condition: "stopped" });
	const resume = await change(served, session, "resume");
	expect((await resume.execute()).status).toBe("recovered");
	expect(fixture.world.changes.slice(1)).toEqual(["start"]);
});

it("starts nothing again once the trial has ended", async (ctx) => {
	const fixture = await deployment(ctx);
	const trialOf = async () =>
		({ id: "trial-1", state: "ended", endsAt: 0 }) as const;
	const served = await serve(ctx, {
		...fixture,
		input: { ...fixture.input, trialOf },
	});
	const session = await signIn(served);
	const pause = await change(served, session, "pause");
	expect((await pause.execute()).status).toBe("recovered");
	const resume = await change(served, session, "resume");
	expect((await resume.execute()).status).toBe("failed");
	expect(fixture.world.changes).toEqual(["stop --timeout 10"]);
	expect(fixture.reports.join()).toContain("trial in this folder has ended");
});

it("restarts only the unhealthy service, and a lost retry stays unknown and never runs twice", async (ctx) => {
	const fixture = await deployment(ctx);
	await fixture.set(["web"], "running", "unhealthy");
	const first = await serve(ctx, fixture);
	const session = await signIn(first);
	fixture.world.failStart = true;
	const lost = await change(first, session, "retry");
	expect((await lost.execute()).status).toBe("unknown");
	const done = fixture.world.changes.length;
	expect((await lost.execute()).status).toBe("unknown");
	expect(fixture.world.changes).toHaveLength(done);
	expect(fixture.world.changes[0]).toBe("restart --no-deps --timeout 10 web");
	await first.stop();

	fixture.world.failStart = false;
	await fixture.set(["web"], "running", "unhealthy");
	const second = await serve(ctx, fixture);
	const again = await signIn(second);
	expect(
		await command(second, again, {
			intent: "inspect",
			operationId: lost.operationId,
		}),
	).toMatchObject({ status: "unknown" });
	const retry = await change(second, again, "retry");
	expect((await retry.execute()).status).toBe("recovered");
});

it("restarts every container once and refuses another within five minutes", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const restart = await change(served, session, "restart");
	expect((await restart.execute()).status).toBe("recovered");
	expect((await restart.execute()).status).toBe("recovered");
	expect(fixture.world.changes).toEqual(["stop --timeout 10", "start"]);
	const again = await command(served, session, {
		intent: "propose",
		request: {
			action: "restart",
			target: revision,
			budgetMicros: 0,
			expiresAtMs: Date.now() + 240_000,
		},
	});
	expect(again).toMatchObject({ status: "refused", reason: "cooldown" });
});

it("stops nothing when an approved container is missing", async (ctx) => {
	const fixture = await deployment(ctx);
	fixture.world.members = fixture.world.members.slice(0, 1);
	await fixture.set(["db"], "running", "healthy");
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const restart = await change(served, session, "restart");
	expect((await restart.execute()).status).not.toBe("recovered");
	expect(fixture.world.changes).toEqual([]);
	expect(fixture.reports.join()).toContain(
		"No container is left for web. Run `hobo down`, then `hobo up`",
	);
});

it("does not call a restart verified when no container restarted", async (ctx) => {
	const fixture = await deployment(ctx);
	const { run, world } = fixture;
	vi.useFakeTimers({ toFake: ["Date"] });
	ctx.onTestFinished(() => {
		vi.useRealTimers();
	});
	let lost = false;
	const served = await serve(ctx, {
		...fixture,
		run: async (args) => {
			if (args[3] === "stop") {
				lost = true;
				await rm(join(fixture.input.projectDir, "services.json"));
			}
			if (lost) throw new Error("Engine lost");
			return run(args);
		},
	});
	const session = await signIn(served);
	const restart = await change(served, session, "restart");
	expect((await restart.execute()).status).toBe("unknown");
	lost = false;
	await fixture.set([], "running", "healthy");
	vi.advanceTimersByTime(40_000);
	await command(served, session, { intent: "diagnose" });
	expect((await restart.execute()).status).toBe("failed");
	expect(world.changes).toEqual([]);
});

it("states that a stopped local installation costs nothing, unless its app names a charge", async (ctx) => {
	const charges = async (module: string) => {
		const fixture = await deployment(ctx);
		await writeFile(join(fixture.input.projectDir, "observer.mjs"), module);
		const served = await serve(ctx, fixture);
		const { application } = await seen(served, await signIn(served));
		return isJsonObject(application) ? application.stoppedCharges : undefined;
	};
	expect(await charges(observerModule)).toEqual([
		{
			item: "Host and storage on this computer",
			monthlyMicros: 0,
			currency: "USD",
		},
	]);
	const named = [{ item: "Rented disk", currency: "USD" }];
	expect(
		await charges(
			observerModule.replace(
				"services, logs",
				`stoppedCharges: ${JSON.stringify(named)}, services, logs`,
			),
		),
	).toEqual(named);
});

it("counts failed checks into one alert across a restart of the host and clears it", async (ctx) => {
	const fixture = await deployment(ctx);
	const { input } = fixture;
	const observer = join(input.projectDir, "observer.mjs");
	await writeFile(
		observer,
		observerModule.replace(
			"services, logs",
			'disk: JSON.parse(readFileSync(new URL("disk.json", import.meta.url), "utf8")), services, logs',
		),
	);
	const disk = (usedMiB: number) =>
		writeFile(
			join(input.projectDir, "disk.json"),
			JSON.stringify({ usedMiB, totalMiB: 100 }),
		);
	await disk(99);
	const alerts = async () => {
		const served = await serve(ctx, fixture);
		const { application } = await seen(served, await signIn(served));
		await served.stop();
		return isJsonObject(application) ? application.alerts : undefined;
	};
	const served = await serve(ctx, fixture);
	expect(await seen(served, await signIn(served))).toMatchObject({
		actions: ["pause", "resume", "retry"],
	});
	await served.stop();
	const [first] = (await alerts()) as JsonObject[];
	await alerts();
	const [third] = (await alerts()) as JsonObject[];
	expect(third).toMatchObject({
		alertId: first?.alertId,
		condition: "disk",
	});
	expect(Number(third?.failures)).toBeGreaterThanOrEqual(3);
	await disk(10);
	expect(await alerts()).toEqual([]);
	await disk(99);
	expect(await alerts()).toMatchObject([
		{ condition: "disk", failures: expect.any(Number) },
	]);
});

it("keeps one alert for a failed backup across host restarts until a backup completes", async (ctx) => {
	const fixture = await deployment(ctx);
	const { projectDir, hoboHome } = fixture.input;
	await writeFile(
		join(projectDir, "observer.mjs"),
		observerModule
			.replace(
				"{ scope, confirmedByOwner }",
				"{ scope, confirmedByOwner, hoboHome }",
			)
			.replace(
				"services, logs",
				'...JSON.parse(readFileSync(hoboHome + "/backup.json", "utf8")), services, logs',
			),
	);
	const backup = async (result: JsonObject) => {
		await writeFile(join(hoboHome, "backup.json"), JSON.stringify(result));
		const served = await serve(ctx, fixture);
		const { application } = await seen(served, await signIn(served));
		await served.stop();
		return isJsonObject(application) ? application.alerts : undefined;
	};
	expect(await backup({})).toEqual([]);
	const [first] = (await backup({ backup: "failed" })) as JsonObject[];
	expect(await backup({ backup: "failed" })).toEqual([
		expect.objectContaining({ alertId: first?.alertId, condition: "backup" }),
	]);
	expect(await backup({})).toHaveLength(1);
	const completed = { backup: "completed", backupCompletedAtMs: Date.now() };
	expect(await backup(completed)).toEqual([]);
	expect(await backup({})).toEqual([]);
});

it("reports the deployment to its owner without private values", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const preview = { intent: "preview" };
	const path = "/v1/operations/report";
	expect((await served.post(path, preview)).status).toBe(403);
	const reply = await served.post(path, preview, session);
	expect(reply.status).toBe(200);
	const body = await reply.text();
	expect(body).toContain('"state":"ready-for-sign-in"');
	for (const hidden of ["Sample", "sample-", ":4312", fixture.projectName])
		expect(body).not.toContain(hidden);
});

it("refuses a plan after the containers changed", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const pause = await change(served, session, "pause");
	await fixture.set(["web"], "running", "healthy");
	expect(await pause.execute()).toMatchObject({
		status: "refused",
		reason: "stale",
	});
	expect(fixture.world.changes).toEqual([]);
});

it("does not carry an approved plan over to containers that replaced them while it waited", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const pause = await change(served, session, "pause");
	const held = Promise.withResolvers<void>();
	const locked = Promise.withResolvers<void>();
	const other = withContainerLifecycle(
		fixture.input.hoboHome,
		fixture.id,
		() => {
			locked.resolve();
			return held.promise;
		},
	);
	await locked.promise;
	const result = pause.execute();
	await vi.waitFor(async () =>
		expect(
			await command(served, session, {
				intent: "inspect",
				operationId: pause.operationId,
			}),
		).toMatchObject({ status: "started" }),
	);
	await fixture.set(["web"], "running", "healthy");
	held.resolve();
	await other;
	expect((await result).status).toBe("failed");
	expect(fixture.world.changes).toEqual([]);
});

it("starts nothing while the containers differ from their approval", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	await (await change(served, session, "pause")).execute();
	fixture.world.drifted = true;
	const resume = await change(served, session, "resume");
	expect((await resume.execute()).status).toBe("failed");
	expect(fixture.world.changes).toEqual(["stop --timeout 10"]);
	expect(fixture.reports).toEqual([
		"hobo serve control: the resume did not finish. Drift",
	]);
});

it("keeps an approved plan across refreshes and still plans after a long read", async (ctx) => {
	const fixture = await deployment(ctx);
	vi.useFakeTimers({ toFake: ["Date"] });
	ctx.onTestFinished(() => {
		vi.useRealTimers();
	});
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const diagnose = () => command(served, session, { intent: "diagnose" });
	await diagnose();
	vi.advanceTimersByTime(250_000);
	const pause = await change(served, session, "pause");
	expect(pause.approve.status).toBe("approved");
	vi.advanceTimersByTime(40_000);
	await diagnose();
	expect((await pause.execute()).status).toBe("recovered");
});

it("touches no container that the approval does not name", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	fixture.world.members = fixture.world.members.map((member) => ({
		...member,
		approval: `sha256:${"0".repeat(64)}`,
	}));
	const pause = await change(served, session, "pause");
	expect((await pause.execute()).status).toBe("failed");
	expect(fixture.world.changes).toEqual([]);
});

it("keeps the owner's confirmation for one revision across a restart", async (ctx) => {
	const fixture = await deployment(ctx);
	const first = await serve(ctx, fixture);
	const session = await signIn(first);
	const model = async (served: Served, session: string) => {
		const { application } = await seen(served, session);
		return isJsonObject(application) ? application.model : undefined;
	};
	expect(await model(first, session)).toBe("unknown");
	const confirm = (value: string) =>
		first.post(
			"/v1/operations/confirm",
			{ intent: "confirm", revision: value },
			session,
		);
	expect((await confirm("b".repeat(40))).status).toBe(409);
	expect((await confirm(revision)).status).toBe(200);
	expect(await model(first, session)).toBe("owner-confirmed");
	await first.stop();
	const second = await serve(ctx, fixture);
	expect(await model(second, await signIn(second))).toBe("owner-confirmed");
});

it("counts a confirmation the owner gives after deleting an earlier install", async (ctx) => {
	const fixture = await deployment(ctx);
	const { hoboHome, projectDir } = fixture.input;
	const { id } = containerProjectIdentity(projectDir);
	await writeFile(
		join(hoboHome, "local-containers", `${id}.deleted`),
		new Date(Date.now() - 1).toISOString(),
	);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	const intent = { intent: "confirm", revision };
	await served.post("/v1/operations/confirm", intent, session);
	expect(await seen(served, session)).toMatchObject({
		application: { model: "owner-confirmed" },
	});
});

it("offers no page for a project without an approval or an observer", async (ctx) => {
	const { approvalFile, input, run } = await deployment(ctx);
	await writeFile(join(input.projectDir, "package.json"), "{}");
	expect(await openLocalApplication(input, run)).toBeUndefined();
	const manifest = (value: string) =>
		writeFile(join(input.projectDir, "package.json"), value);
	await manifest(
		'{"type":"module","exports":{"./application":{"types":"./a.d.ts","default":"./observer.mjs"}}}',
	);
	const local = await openLocalApplication(input, run);
	expect(local).toBeDefined();
	local?.close();
	await manifest('{"exports":{"./application":["./observer.mjs"]}}');
	await expect(openLocalApplication(input, run)).rejects.toThrow("as a path");
	await rm(approvalFile);
	expect(await openLocalApplication(input, run)).toBeUndefined();
});

it.each([
	["stopped", [], "stopped"],
	["degraded", ["disk-full"], "volume-full"],
	["degraded", ["unexpected-response", "tls-failed"], "certificate-expired"],
	["degraded", ["unexpected-response"], "unknown"],
	["starting", [], "unknown"],
	["model-needed", [], "healthy"],
] as const)("maps %s with %j to %s", (state, reasons, condition) => {
	const faults = reasons.map((reason) => ({
		reason,
		owner: "",
		next: "",
		correlationId: "",
	}));
	expect(conditionOf({ state, faults })).toBe(condition);
});

it("offers no change once the containers are removed", async (ctx) => {
	const fixture = await deployment(ctx);
	const served = await serve(ctx, fixture);
	const session = await signIn(served);
	expect(await seen(served, session)).toMatchObject({
		actions: ["pause", "restart", "resume", "retry"],
	});
	fixture.world.members = [];
	expect(await seen(served, session)).toMatchObject({ actions: [] });
});

it("deletes the installation the owner approved and nothing after it changed", async (ctx) => {
	const fixture = await deployment(ctx);
	const { projectName, world } = fixture;
	let volumes = ["data", "uploads"];
	let stuck = "uploads";
	const removed: string[] = [];
	const run = async (args: readonly string[]) => {
		const row = (name: string, id: string, approval = "") =>
			JSON.stringify({ name, id, trial: "", project: projectName, approval });
		const listed = args.includes("--format");
		if (args[0] === "ps" && listed)
			return world.members
				.map(({ approval, id, name }) =>
					row(`${projectName}-${name}`, id, approval),
				)
				.join("\n");
		if (args.join(" ").includes("range .Mounts")) return "";
		if (args[0] === "image" || args[0] === "network") return "";
		if (args[0] === "stop") return "";
		if (args[0] === "rm") {
			world.members = [];
			return "";
		}
		if (args[0] !== "volume") return fixture.run(args);
		if (args[1] === "rm") {
			volumes = volumes.filter((name) => {
				const gone = args.includes(`${projectName}_${name}`) && name !== stuck;
				if (gone) removed.push(name);
				return !gone;
			});
			return "";
		}
		if (args.includes("dangling=true")) return "";
		const names = volumes.map((name) => `${projectName}_${name}`);
		return names.map((name) => (listed ? row(name, name) : name)).join("\n");
	};
	const recordedHome = join(
		fixture.input.projectDir,
		".hobo/local-container-home.json",
	);
	await mkdir(join(fixture.input.projectDir, ".hobo"));
	await writeFile(recordedHome, JSON.stringify(tmpdir()));
	const served = await serve(ctx, { ...fixture, run });
	const session = await signIn(served);
	expect(await seen(served, session)).toMatchObject({
		actions: ["pause", "restart", "resume", "retry"],
	});
	await writeFile(recordedHome, JSON.stringify(fixture.input.hoboHome));
	expect(await seen(served, session)).toMatchObject({
		actions: ["pause", "restart", "resume", "retry", "cleanup"],
	});
	const confirm = { intent: "confirm", revision };
	await served.post("/v1/operations/confirm", confirm, session);
	expect(await seen(served, session)).toMatchObject({
		application: { model: "owner-confirmed" },
	});

	const outdated = await change(served, session, "cleanup");
	volumes.push("later");
	expect(await outdated.execute()).toMatchObject({ reason: "stale" });
	expect(removed).toEqual([]);

	const deletion = await change(served, session, "cleanup");
	expect(await deletion.execute()).toMatchObject({
		status: "unknown",
		removal: { removes: [{ item: `volume ${projectName}_uploads` }] },
	});
	expect(removed).toEqual(["data", "later"]);
	expect((await deletion.execute()).status).toBe("unknown");
	expect(removed).toHaveLength(2);

	stuck = "";
	expect(await seen(served, session)).toMatchObject({ actions: ["cleanup"] });
	const rest = await change(served, session, "cleanup");
	for (let replay = 0; replay < 2; replay++)
		expect(await rest.execute()).toMatchObject({
			status: "recovered",
			removal: { removes: [], keeps: expect.any(Array) },
		});
	expect(removed).toEqual(["data", "later", "uploads"]);
	expect(await seen(served, session)).toMatchObject({
		actions: [],
		application: { model: "unknown" },
	});
});

it("keeps serving the control API when the project's observer is broken", async (ctx) => {
	const { input } = await deployment(ctx);
	await writeFile(join(input.projectDir, "observer.mjs"), "export {}");
	const lines: string[] = [];
	const result = await createServeControlCommand({
		env: {},
		hoboHome: input.hoboHome,
		host: "127.0.0.1",
		log: (line) => lines.push(line),
		once: true,
		port: 0,
	}).run(parsedInput("serve", ["control"], { cwd: input.projectDir }) as never);
	expect(result.ok).toBe(true);
	expect(lines.join()).toContain("does not export localObserver");
	expect(lines.join()).not.toContain("sign-in#");
});
