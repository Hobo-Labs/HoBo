import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { CD_DEFAULTS, PromotionState, ReconcileStatus } from "@hobo/cd-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { systemServices } from "../src/cd-machine-service.js";
import { type CdRuntime, openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import { parseJsonValue } from "../src/json.js";
import { registerNativeService } from "./support/native-service.js";

const camp = campIdOf("east", "shop");
const id = `hobo-supervisor-${randomUUID()}`;
const name = process.platform === "linux" ? `${id}.service` : id;
const answer = z.object({ version: z.number(), pid: z.number() });
const pointer = z.object({ active: z.object({ build: z.string() }) });
const interrupted = z.object({ recovery: z.object({ build: z.string() }) });
const cleanups: (() => Promise<void>)[] = [];

let runtime: CdRuntime;
let home = "";
let root = "";
let crash = "";
let invalid = "";
let grants = "";
let port = 0;
let time = Date.now() - 10 * CD_DEFAULTS.verificationWindowMs;
const builds: string[] = [];

async function freePort() {
	const server = createServer().listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = z.object({ port: z.number() }).parse(server.address());
	server.close();
	await once(server, "close");
	return port;
}

async function record(version: number, startup: string) {
	const entry = "service.mjs";
	await writeFile(
		join(home, entry),
		`export const version = ${version};\n${startup}\n`,
	);
	const file = join(home, "application.json");
	await writeFile(
		file,
		JSON.stringify({
			schemaVersion: "hobo.application/v1",
			bindle: "shop",
			kind: "service",
			arch: "universal",
			platform: "portable",
			entry,
			version: `${version}.0.0`,
			files: [entry],
		}),
	);
	const result = await runCdDeploySubcommand(
		runtime.host,
		["build", "record"],
		{ format: "json", file },
	);
	expect(result.ok, result.message).toBe(true);
	return z.object({ buildId: z.string() }).parse(result.data?.build).buildId;
}

const allow = (...allowed: string[]) =>
	writeFile(
		grants,
		JSON.stringify([
			{
				tenant: "local",
				camp,
				bindle: "shop",
				allowed,
				delivery: { type: "machine", root, service: { name, port } },
			},
		]),
		{ mode: 0o600 },
	);

async function reconcile() {
	const { status } = await runtime
		.conductor([camp])
		.reconcileOnce(camp, runtime.ctx);
	return status;
}

async function select(build: string) {
	const promoted = await runCdDeploySubcommand(
		runtime.host,
		["promote", build],
		{ camp, format: "json" },
	);
	expect(promoted.ok, promoted.message).toBe(true);
	await runtime.cd.promotions.tick(runtime.ctx);
	await runtime.cd.rollouts.tick(runtime.ctx);
	expect((await runtime.cd.desired.current(camp))?.buildId).toBe(build);
}

async function rollBack() {
	const rollback = await runCdDeploySubcommand(runtime.host, ["rollback"], {
		camp,
		format: "json",
		reason: "operator returns to version 1",
	});
	expect(rollback.ok, rollback.message).toBe(true);
	expect(await reconcile()).toBe(ReconcileStatus.CONVERGED);
}

async function finishPromotion(build: string) {
	const { cd, ctx } = runtime;
	await cd.inventory.tick(ctx);
	await cd.rollouts.tick(ctx);
	time += CD_DEFAULTS.verificationWindowMs;
	await cd.verification.tick(ctx);
	await cd.rollouts.tick(ctx);
	await cd.promotions.tick(ctx);
	const promotion = (await cd.promotions.list({ campId: camp })).find(
		(candidate) => candidate.buildId === build,
	);
	expect(promotion?.state, JSON.stringify(promotion?.reasons)).toBe(
		PromotionState.PROMOTED,
	);
}

async function served() {
	const response = await fetch(`http://127.0.0.1:${port}/`, {
		signal: AbortSignal.timeout(5_000),
	});
	return answer.parse(await response.json());
}

const activeBuild = async () =>
	pointer.parse(
		parseJsonValue(await readFile(join(root, "active.json"), "utf8")),
	).active.build;

async function stopService() {
	await systemServices.change(name, "stop");
	await vi.waitFor(() => expect(served()).rejects.toThrow(), {
		timeout: 10_000,
		interval: 200,
	});
}

async function interruptRecovery() {
	await writeFile(invalid, JSON.stringify([{ tenant: "local" }]), {
		mode: 0o600,
	});
	for (let pass = 0; pass < 2; pass++) {
		expect(await reconcile()).toBe(ReconcileStatus.BLOCKED);
		const { recovery } = interrupted.parse(
			parseJsonValue(await readFile(join(root, "active.json"), "utf8")),
		);
		expect(recovery.build).toBe(version(1));
	}
}

function version(number: number) {
	const build = builds[number - 1];
	if (!build) throw new Error(`Version ${number} was not recorded.`);
	return build;
}

describe(`native supervisor on ${process.platform} ${release()} at ${new Date().toISOString()}`, () => {
	beforeAll(async () => {
		home = await realpath(await mkdtemp(join(tmpdir(), "hobo-supervisor-")));
		cleanups.push(() =>
			rm(home, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 200,
			}),
		);
		root = join(home, "installed");
		crash = join(home, "crash");
		invalid = join(home, "invalid.json");
		await mkdir(root, { mode: 0o700 });
		grants = join(home, "grants.json");
		port = await freePort();
		const topology = join(home, "topology.json");
		await writeFile(
			topology,
			JSON.stringify({
				camps: [
					{
						campId: camp,
						yardId: "east",
						provider: "hobo-application",
						envType: "staging",
					},
				],
			}),
		);
		const opened = await openCdRuntime({
			home,
			cwd: home,
			simulate: false,
			now: () => time,
			env: {
				HOBO_TENANT: "local",
				HOBO_USER: "operator",
				HOBO_CD_APPLICATION_TARGETS: grants,
			},
			topologyFiles: [topology],
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		runtime = opened.value;
		cleanups.push(() => runtime.close());
		for (const [index, startup] of [
			"export const status = 200;",
			"export const status = 200;",
			`import { existsSync, renameSync } from "node:fs";
if (existsSync(${JSON.stringify(invalid)}))
	renameSync(${JSON.stringify(invalid)}, ${JSON.stringify(grants)});
if (existsSync(${JSON.stringify(crash)})) process.exit(1);
export const status = 503;`,
		].entries())
			builds.push(await record(index + 1, startup));
		await allow(...builds);
		await select(version(1));
		expect(await reconcile()).toBe(ReconcileStatus.BLOCKED);
		await expect(activeBuild()).rejects.toThrow();
		const program = join(home, "program.mjs");
		await copyFile(
			join(import.meta.dirname, "support", "native-service-program.mts"),
			program,
		);
		const service = await registerNativeService({
			id,
			directory: home,
			command: [process.execPath, program, root, String(port)],
		});
		cleanups.push(() => service.remove());
		expect(service.name).toBe(name);
	}, 120_000);

	afterAll(async () => {
		const failures: unknown[] = [];
		for (const cleanup of cleanups.reverse())
			await cleanup().catch((error) => failures.push(error));
		expect(failures).toEqual([]);
		expect(await systemServices.available(name).catch(() => false)).toBe(false);
	}, 60_000);

	it("installs an approved version and leaves a healthy service running", async () => {
		expect(await systemServices.available(name)).toBe(true);
		expect(await reconcile()).toBe(ReconcileStatus.CONVERGED);
		const first = await served();
		expect(first.version).toBe(1);
		expect(await reconcile()).toBe(ReconcileStatus.CONVERGED);
		expect(await served()).toEqual(first);
		await finishPromotion(version(1));
	}, 60_000);

	it("restarts the active version after the service stops", async () => {
		const { pid } = await served();
		await stopService();
		expect(await reconcile()).toBe(ReconcileStatus.CONVERGED);
		const restarted = await served();
		expect(restarted.version).toBe(1);
		expect(restarted.pid).not.toBe(pid);
	}, 60_000);

	it("promotes the next version into the same service", async () => {
		await select(version(2));
		expect(await reconcile()).toBe(ReconcileStatus.CONVERGED);
		expect((await served()).version).toBe(2);
		expect(await activeBuild()).toBe(version(2));
		await finishPromotion(version(2));
	}, 60_000);

	it("refuses to start a version whose approval was revoked", async () => {
		await stopService();
		await allow(version(1));
		expect(await reconcile()).toBe(ReconcileStatus.BLOCKED);
		await expect(served()).rejects.toThrow();
		expect(await activeBuild()).toBe(version(2));
		await allow(...builds);
		expect(await reconcile()).toBe(ReconcileStatus.CONVERGED);
		expect((await served()).version).toBe(2);
	}, 60_000);

	it("restores the previous version when an operator rolls back", async () => {
		await rollBack();
		expect((await served()).version).toBe(1);
		expect(await activeBuild()).toBe(version(1));
	}, 60_000);

	it("restarts the last healthy version when the next one fails its probe", async () => {
		const { pid } = await served();
		await select(version(3));
		expect(await reconcile()).toBe(ReconcileStatus.BLOCKED);
		expect(await activeBuild()).toBe(version(1));
		const restored = await served();
		expect(restored.version).toBe(1);
		expect(restored.pid).not.toBe(pid);
	}, 60_000);

	it("returns to the previous version after an invalid grants file is repaired", async () => {
		expect((await served()).version).toBe(1);
		await interruptRecovery();
		await allow(version(1));
		expect(await reconcile()).toBe(ReconcileStatus.CONVERGING);
		expect(await activeBuild()).toBe(version(1));
		const restored = await served();
		expect(restored.version).toBe(1);
		expect(await reconcile()).toBe(ReconcileStatus.BLOCKED);
		expect(await served()).toEqual(restored);
	}, 60_000);

	it("stops the service when a repaired grants file approves no version", async () => {
		await writeFile(crash, "");
		await allow(...builds);
		await interruptRecovery();
		await allow();
		expect(await reconcile()).toBe(ReconcileStatus.CONVERGING);
		await expect(served()).rejects.toThrow();
		await expect(activeBuild()).rejects.toThrow();
		expect(await reconcile()).toBe(ReconcileStatus.BLOCKED);
		await expect(served()).rejects.toThrow();
	}, 60_000);
});
