import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import type { dockerCommand } from "../src/local-container-engine.js";
import {
	containerProjectIdentity,
	fingerprint,
} from "../src/local-container-plan.js";
import { withContainerLifecycle } from "../src/local-containers.js";
import type { LocalTrialLimit } from "../src/local-trial.js";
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

async function deployment({ onTestFinished }: TestContext) {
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
		secrets: {},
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
							StartedAt: `${world.starts}`,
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

async function resumeDuringTrial(
	ctx: TestContext,
	limits: readonly (() => LocalTrialLimit)[],
	hang: number,
) {
	const fixture = await deployment(ctx);
	const pending = [...limits];
	const trialLimit = async () =>
		pending.shift()?.() ?? { ended: false, endsAt: undefined };
	let hangs = hang;
	const run: typeof dockerCommand = async (args, _stdin, _timeout, signal) => {
		if (args[3] === "start" && signal && hangs-- > 0) {
			fixture.world.changes.push("start");
			if (!signal.aborted) await once(signal, "abort");
			throw signal.reason;
		}
		return fixture.run(args);
	};
	const served = await serve(ctx, {
		...fixture,
		run,
		input: { ...fixture.input, trialLimit },
	});
	const session = await signIn(served);
	const pause = await change(served, session, "pause");
	expect((await pause.execute()).status).toBe("recovered");
	const resume = await change(served, session, "resume");
	const { status } = await resume.execute();
	return { status, fixture };
}

it("starts nothing again once the trial has ended", async (ctx) => {
	const { status, fixture } = await resumeDuringTrial(
		ctx,
		[() => ({ ended: true, endsAt: undefined })],
		0,
	);
	expect(status).toBe("failed");
	expect(fixture.world.changes).toEqual(["stop --timeout 10"]);
	expect(fixture.reports.join()).toContain("trial in this folder has ended");
});

it("stops a resume that is still starting when the trial ends", async (ctx) => {
	const { status, fixture } = await resumeDuringTrial(
		ctx,
		[
			() => ({ ended: false, endsAt: Date.now() + 300 }),
			() => ({ ended: true, endsAt: undefined }),
		],
		1,
	);
	expect(status).toBe("failed");
	expect(fixture.world.changes).toEqual([
		"stop --timeout 10",
		"start",
		"stop --timeout 10",
	]);
	expect(fixture.reports.join()).toContain("trial in this folder has ended");
});

it("finishes a resume when the owner keeps the trial meanwhile", async (ctx) => {
	const { status, fixture } = await resumeDuringTrial(
		ctx,
		[() => ({ ended: false, endsAt: Date.now() + 300 })],
		1,
	);
	expect(status).toBe("recovered");
	expect(fixture.world.changes.at(-1)).toBe("start");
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
		actions: ["pause", "resume", "retry"],
	});
	fixture.world.members = [];
	expect(await seen(served, session)).toMatchObject({ actions: [] });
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
