import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CD_DEFAULTS, CD_EVENTS, CD_STREAMS } from "@hobo/cd-core";
import { PROMOTION_REASON } from "@hobo/cd-core/promotion";
import { repoPath } from "@hobo/repo-root";
import { expect, it, onTestFinished } from "vitest";
import { yardProvider } from "../src/cd-production-yard.js";
import { parseJsonObject } from "../src/json.js";
import {
	hash,
	live,
	retainedYard,
	station,
	yardOperator,
} from "./support/cd-yard-fixture.js";

const support = (name: string) => join(import.meta.dirname, "support", name);
const loaders = [
	repoPath(import.meta.url, "scripts/lib/ts-loader.mts"),
	repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
];
const hobo = join(import.meta.dirname, "..", "dist", "bin", "hobo.js");

const afterLeasesMs = 80_000;
const workerRunMs = 60_000;

type Plan = Awaited<ReturnType<ReturnType<typeof yardOperator>["prepare"]>>;

function start(home: string, args: readonly string[]) {
	const child = spawn(process.execPath, args, {
		cwd: home,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			HOBO_HOME: home,
			HOBO_STATION: station,
			NODE_COMPILE_CACHE: join(home, "compiled"),
			NODE_NO_WARNINGS: "1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	onTestFinished(() => void child.kill("SIGKILL"));
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const closed = new Promise<NodeJS.Signals | number | null>((resolve) =>
		child.on("close", (code, signal) => resolve(signal ?? code)),
	);
	return {
		child,
		closed,
		output: () => `${stdout}\n${stderr}`,
		json: () => parseJsonObject(stdout),
	};
}

it("recovers a promotion and a rollback with their own keys after kill -9", async () => {
	const home = await mkdtemp(join(tmpdir(), "yard-kill-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const time = { now: Date.now() };
	const fixture = await retainedYard(home, () => time.now);
	const operator = yardOperator(fixture, time);
	onTestFinished(() => operator.runtime.close());
	const { one, two, three } = fixture;
	const sent = () => {
		const file = join(home, "provider.jsonl");
		return existsSync(file)
			? readFileSync(file, "utf8").trim().split("\n").length
			: 0;
	};
	const pass = (ms: number) => {
		time.now += ms;
	};
	const worker = (
		plan: Plan,
		verb: "execute" | "recover",
		command: string,
		stop?: Readonly<{ type: string; stream: string; marker: string }>,
	) =>
		start(home, [
			...[
				...loaders,
				...(stop ? [support("stop-after-commit.ts")] : []),
			].flatMap((path) => ["--import", path]),
			support("cd-yard-worker.ts"),
			String(time.now - Date.now()),
			verb,
			plan.active.releaseId,
			plan.planDigest,
			`${command}-${plan.active.generation}`,
			...(stop ? [stop.type, stop.stream, stop.marker] : []),
		]);
	const killed = async (
		plan: Plan,
		verb: "execute" | "recover",
		point: Readonly<{ type: string; stream: string }>,
		command = "first",
	) => {
		await writeFile(join(home, "active.json"), JSON.stringify(plan.active), {
			mode: 0o600,
		});
		const marker = join(home, `${plan.active.generation}-${command}.stopped`);
		const holder = worker(plan, verb, command, { ...point, marker });
		await Promise.race([
			expect.poll(() => existsSync(marker), { timeout: 30_000 }).toBe(true),
			holder.closed.then(() => {
				throw new Error(`The holder never stopped: ${holder.output()}`);
			}),
		]);
		holder.child.kill("SIGKILL");
		expect(await holder.closed).toBe("SIGKILL");
	};
	const campEvent = (type: string) => ({
		type,
		stream: CD_STREAMS.campSpec(live),
	});
	const beforeSending = {
		type: "release.OperationIntent",
		stream: "cd-operation-",
	};
	const rollBack = async (setId: string, key: string) => {
		const clock = `const now = Date.now; Date.now = () => now() + ${time.now - Date.now()};`;
		const other = start(home, [
			"--import",
			`data:text/javascript,${encodeURIComponent(clock)}`,
			hobo,
			"cd",
			"rollback",
			"--camp",
			live,
			"--to",
			setId,
			"--reason",
			"another operator",
			"--idempotency-key",
			key,
			"--cwd",
			home,
			"--json",
		]);
		const status = await other.closed;
		return { status, output: other.output() };
	};
	const refused = async (setId: string) =>
		expect((await rollBack(setId, "another")).output).toContain(
			PROMOTION_REASON.campHeld,
		);
	const finish = async (
		plan: Plan,
		verb: "execute" | "recover",
		command = "again",
	) => {
		pass(afterLeasesMs);
		const survivor = worker(plan, verb, command);
		await survivor.closed;
		pass(workerRunMs);
		return survivor.json()?.reason ?? survivor.output();
	};
	const sets = () => operator.runtime.cd.desired.history(live);

	const promotion = await operator.prepare(one, live, "none");
	await killed(promotion, "execute", beforeSending);
	pass(afterLeasesMs);
	await killed(
		promotion,
		"execute",
		campEvent(CD_EVENTS.DeltaOpened),
		"second",
	);
	expect(await sets()).toHaveLength(0);
	await refused("unknown");
	expect(await finish(promotion, "execute")).toBe("ACCEPTED");
	const [target] = await sets();
	if (!target) throw new Error("Missing promoted Set");
	expect(await sets()).toMatchObject([{ buildId: one.buildId }]);
	expect(sent()).toBe(2);

	const settle = async (plan: Plan) => {
		pass(CD_DEFAULTS.verificationWindowMs);
		expect((await plan.act("execute", "executor", "verify")).reason).toBe(
			"ACCEPTED",
		);
	};
	const ship = async (release: typeof two, from: string) => {
		const newer = await operator.prepare(release, live, from);
		expect((await newer.act("execute", "executor", "ship")).reason).toBe(
			"ACCEPTED",
		);
		const shipped = await newer.read();
		if (!shipped) throw new Error("Missing newer Set");
		expect(shipped.buildId).toBe(release.buildId);
		await settle(newer);
		return shipped.setId;
	};
	await settle(promotion);
	const bad = await ship(two, target.setId);
	expect(sent()).toBe(4);
	const recovery = await operator.prepare(
		one,
		live,
		bad,
		undefined,
		target.setId,
	);
	await killed(recovery, "recover", beforeSending);
	pass(afterLeasesMs);
	await killed(recovery, "recover", campEvent(CD_EVENTS.DeltaOpened), "second");
	expect(await sets()).toHaveLength(2);
	await refused(target.setId);
	expect(await finish(recovery, "recover", "first")).toBe("UNKNOWN_OUTCOME");
	expect(await sets()).toHaveLength(2);
	expect(sent()).toBe(4);
	expect(await finish(recovery, "recover")).toBe("ACCEPTED");
	const [restored] = await sets();
	expect(await sets()).toHaveLength(3);
	expect(restored).toMatchObject({
		buildId: one.buildId,
		predecessorSetId: bad,
	});
	expect(sent()).toBe(6);
	if (!restored) throw new Error("Missing restored Set");

	const worse = await ship(two, restored.setId);
	const landed = await operator.prepare(
		one,
		live,
		worse,
		undefined,
		target.setId,
	);
	await killed(landed, "recover", campEvent(CD_EVENTS.SetCreated));
	expect(await sets()).toHaveLength(5);
	expect(await finish(landed, "recover")).toBe("STALE_PLAN");
	expect(await sets()).toHaveLength(5);
	expect(sent()).toBe(8);
	const [kept] = await sets();
	if (!kept) throw new Error("Missing landed Set");
	expect((await rollBack(kept.setId, "settle")).status).toBe(0);
	const observed = async (key: string) => {
		const operationId = hash(key);
		const configDigest = hash("reviewed");
		const provider = yardProvider(
			operator.runtime,
			{
				enrolled: undefined,
				rollout: undefined,
				requireProbe: false,
				configDigest,
				campId: live,
				sourceCampId: undefined,
				baseId: worse,
				base: undefined,
				buildId: one.buildId,
				planHash: kept.planHash,
				restore: target.setId,
				current: kept,
			},
			key,
			{ operationId, configDigest },
			async () => false,
		);
		const { status } = await provider.observe(
			{ operationId, requestDigest: configDigest, fence: 1n },
			operator.runtime.ctx,
		);
		return status;
	};
	expect(await observed(landed.planDigest)).toBe("unknown");
	expect(await observed("never-used")).toBe("absent");
	const replaced = await ship(three, kept.setId);
	expect(sent()).toBe(10);

	const last = await operator.prepare(two, live, replaced);
	await killed(last, "execute", campEvent(CD_EVENTS.SetCreated));
	expect(await sets()).toHaveLength(7);
	expect(sent()).toBe(10);
	expect(await finish(last, "execute")).toBe("ACCEPTED");
	expect(await sets()).toHaveLength(7);
	expect(sent()).toBe(12);
}, 300_000);
