import { type ChildProcess, spawn } from "node:child_process";
import {
	copyFile,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PromotionState, ReconcileStatus } from "@hobo/cd-core";
import type { CanaryTrialSubject } from "@hobo/cd-core/rollout";
import { createBoundedFetchTransport } from "@hobo/core";
import { expect, type TestContext, vi } from "vitest";
import { z } from "zod";
import { packageApplication } from "../../src/cd-application.js";
import type { DeclaredCanaryTrial } from "../../src/cd-canary-trial.js";
import { runCdDeploySubcommand } from "../../src/cd-deploy.js";
import type { DeclaredReleaseWatch } from "../../src/cd-release-watch.js";
import { type CdRuntime, openCdRuntime } from "../../src/cd-runtime.js";
import { startCdServer } from "../../src/cd-serve.js";
import { campIdOf } from "../../src/cd-topology.js";
import { YARD_SERVING_SUITE } from "../../src/cd-yard-traffic.js";
import { createSelfHostedHttpsFixture } from "./https-fixture.js";

const HOBO = fileURLToPath(new URL("../../dist/bin/hobo.js", import.meta.url));
export const campId = campIdOf("edge", "staging");
const CLOCK = new URL("./scaled-clock.mjs", import.meta.url).href;
const MINUTE_MS = 60_000;
const DURATION_MS = 20_000;
const shiftSchema = z.object({
	atMs: z.number(),
	percent: z.number(),
	planId: z.string(),
});
export type Health =
	| "healthy"
	| "regression"
	| "shared-dependency-outage"
	| "provider-fault"
	| "blackout";

async function listen(server: Server) {
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return z.object({ port: z.number() }).parse(server.address()).port;
}

async function stationHome() {
	const home = await mkdtemp(join(tmpdir(), "hobo-canary-trial-"));
	const at = (name: string) => join(home, name);
	const station = at("station.mjs");
	await copyFile(
		fileURLToPath(new URL("./cd-canary-station.mjs", import.meta.url)),
		station,
	);
	await symlink(
		fileURLToPath(new URL("../../node_modules", import.meta.url)),
		at("node_modules"),
		"dir",
	);
	const env = {
		HOBO_STATION: "ops",
		HOBO_TENANT: "acme",
		HOBO_CD_APPLICATION_TARGETS: at("grants.json"),
		HOBO_CD_TICK_MS: "1000",
		HOBO_USER: "ops-lead",
	};
	return { home, at, station, env };
}

function minuteErrors(endpoint: string) {
	return {
		endpoint,
		rate: 'app_error_ratio{build="$build"}[1m]',
		requests: 'app_requests{build="$build"}[1m]',
		limit: 0.05,
		minRequests: 100,
	};
}

function watchDeclaration(endpoint: string, origin: string) {
	return {
		camp: campId,
		errors: minuteErrors(endpoint),
		availability: {
			baseline: `${origin}/old`,
			candidate: `${origin}/new`,
		},
		reconciliation: { maxLagSeconds: 120 },
	};
}

function declaration(endpoint: string, mode: string) {
	return {
		camp: campId,
		mode,
		durationMs: DURATION_MS,
		operator: "ops-lead",
		errors: minuteErrors(endpoint),
		observer: {
			name: "edge-router",
			endpoint,
			requests: 'edge_requests{build="$build"}[$window]',
		},
	};
}

export async function refusedTrial({
	station: name = "staging",
	simulate = false,
	trial = {},
	watch,
	host = false,
}: Readonly<{
	host?: boolean;
	station?: string;
	simulate?: boolean;
	trial?: Partial<DeclaredCanaryTrial> | null;
	watch?: Partial<DeclaredReleaseWatch>;
}>) {
	const { home, at, station, env } = await stationHome();
	try {
		await writeFile(at("camp.json"), JSON.stringify(name));
		await writeFile(at("grants.json"), "[]", { mode: 0o600 });
		await writeFile(
			at("trial.json"),
			JSON.stringify(
				trial
					? [{ ...declaration("http://127.0.0.1:9", "manual"), ...trial }]
					: [],
			),
		);
		if (watch)
			await writeFile(
				at("watches.json"),
				JSON.stringify([
					{
						...watchDeclaration(
							"http://127.0.0.1:9",
							"https://checkout.example.test",
						),
						...watch,
					},
				]),
			);
		const result = await openCdRuntime({
			home,
			cwd: home,
			env,
			simulate,
			topologyFiles: [station],
		});
		if (!result.ok) return result.reasons;
		if (!host) {
			await result.value.close();
			return [];
		}
		return await startCdServer({
			runtime: result.value,
			host: "127.0.0.1",
			port: 0,
			log: () => {},
		}).then(
			async (server) => {
				await server.close();
				return [];
			},
			(error: Error) => [{ message: error.message }],
		);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

export async function trialSubject({
	cd,
	ctx,
}: CdRuntime): Promise<CanaryTrialSubject> {
	for (let tick = 0; tick < 5; tick++) {
		const target = await cd.rollouts.trials.target(campId, 20_000);
		const set = await cd.desired.current(campId);
		if (target && set?.predecessorSetId) {
			const { rolloutId, promotionId } = target.plan;
			return {
				campId,
				rolloutId: rolloutId as CanaryTrialSubject["rolloutId"],
				promotionId: promotionId as CanaryTrialSubject["promotionId"],
				buildId: target.buildId,
				current: set.setId as CanaryTrialSubject["current"],
				predecessor: set.predecessorSetId as CanaryTrialSubject["predecessor"],
				exposedAtMs: target.exposedAtMs,
			};
		}
		await cd.rollouts.tick(ctx);
	}
	throw new Error("No canary.");
}

export async function canaryWorld(
	mode: "shadow" | "manual" | "preauthorized",
	onTestFinished: TestContext["onTestFinished"],
	watch?: Partial<DeclaredReleaseWatch>,
	speed = 1,
) {
	const { home, at, station, env } = await stationHome();
	const builds = new Map<string, "baseline" | "candidate">();
	const faults: { fromMs: number; health: Health }[] = [];
	const healthAt = (atMs: number) =>
		[...faults].reverse().find(({ fromMs }) => fromMs < atMs)?.health ??
		"healthy";

	async function shifts() {
		const text = await readFile(at("shifts.jsonl"), "utf8").catch(() => "");
		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => shiftSchema.parse(JSON.parse(line)));
	}
	async function edgeRequests(cohort: string, fromMs: number, toMs: number) {
		let candidate = 0;
		const log = await shifts();
		for (const [index, { atMs, percent }] of log.entries()) {
			const from = Math.max(fromMs, atMs);
			const to = Math.min(toMs, log[index + 1]?.atMs ?? toMs);
			candidate += (Math.max(0, to - from) * percent) / 1000;
		}
		const total = (toMs - fromMs) / 10;
		return cohort === "candidate" ? candidate : total - candidate;
	}
	const metrics = createServer(async (request, response) => {
		const { searchParams } = new URL(request.url ?? "", "http://metrics");
		const query = searchParams.get("query") ?? "";
		const seconds = Number(searchParams.get("time"));
		const cohort = [...builds].find(([build]) => query.includes(build))?.[1];
		const health = healthAt(seconds * 1000);
		let value: number | undefined;
		if (cohort && health !== "blackout") {
			if (query.startsWith("edge_requests")) {
				const window = Number(/\[(\d+)s\]/u.exec(query)?.[1]) * 1000;
				value = await edgeRequests(
					cohort,
					seconds * 1000 - window,
					seconds * 1000,
				);
			} else if (query.startsWith("app_requests")) value = 500;
			else if (health === "shared-dependency-outage") value = 0.2;
			else value = health === "regression" && cohort === "candidate" ? 0.2 : 0;
		}
		response.setHeader("content-type", "application/json");
		response.end(
			JSON.stringify({
				status: "success",
				data: {
					resultType: "vector",
					result:
						value === undefined
							? []
							: [{ metric: {}, value: [seconds, String(value)] }],
				},
			}),
		);
	});
	const port = await listen(metrics);
	const endpoint = `http://127.0.0.1:${port}`;
	await writeFile(
		at("trial.json"),
		JSON.stringify(watch ? [] : [declaration(endpoint, mode)]),
	);
	const baseMs = Date.now();
	const clock = () =>
		vi.isFakeTimers()
			? Date.now()
			: Math.floor(baseMs + (Date.now() - baseMs) * speed);
	const probe = await createSelfHostedHttpsFixture((request, response) => {
		const health = healthAt(clock());
		if (health === "blackout") {
			request.socket.destroy();
			return;
		}
		response.statusCode =
			health === "provider-fault" && request.url === "/new" ? 503 : 200;
		response.end();
	});
	const probeOrigin = probe.origin;
	if (watch)
		await writeFile(
			at("watches.json"),
			JSON.stringify([
				{ ...watchDeclaration(endpoint, probeOrigin), ...watch },
			]),
		);
	const trusting = probe.fetchImpl;
	const http = createBoundedFetchTransport({
		fetchImpl: (input, init) =>
			String(input instanceof Request ? input.url : input).startsWith(
				probeOrigin,
			)
				? trusting(input, init)
				: fetch(input, init),
	});

	let now = Date.now() - 29 * MINUTE_MS;
	const hosts: Awaited<ReturnType<typeof open>>[] = [];
	const open = async (clock = () => now) => {
		const result = await openCdRuntime({
			home,
			cwd: home,
			env,
			simulate: false,
			http,
			topologyFiles: [station],
			now: clock,
		});
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return result.value;
	};
	const runtime = await open();
	const conductor = runtime.conductor([campId]);
	const { cd, ctx, host } = runtime;
	const allowed: string[] = [];
	async function deploy(version: string, flags: Record<string, string>) {
		await writeFile(
			at("image.ref"),
			`registry.example.test/app@sha256:${version.repeat(64)}`,
		);
		const manifest = await packageApplication(
			{
				schemaVersion: "hobo.application/v1",
				bindle: "checkout",
				kind: "oci",
				entry: "image.ref",
				version,
				platform: "linux",
				arch: "x64",
				files: ["image.ref"],
			},
			at("application.json"),
			cd,
			ctx,
		);
		const built = await cd.ingest.manifest({ manifest }, ctx);
		if (!built.ok) throw new Error(JSON.stringify(built.reasons));
		const { buildId, alias } = built.value;
		allowed.push(buildId);
		builds.set(buildId, version === "1" ? "baseline" : "candidate");
		await writeFile(
			at("grants.json"),
			JSON.stringify([
				{
					camp: campId,
					tenant: "acme",
					bindle: "checkout",
					allowed,
					delivery: {
						type: "yard",
						station: "ops",
						junction: "link",
						yard: "edge",
					},
				},
			]),
			{ mode: 0o600 },
		);
		const promoted = await runCdDeploySubcommand(host, ["promote", alias], {
			camp: campId,
			format: "json",
			...flags,
		});
		expect(promoted.ok, JSON.stringify(promoted)).toBe(true);
		await cd.promotions.tick(ctx);
		await cd.rollouts.tick(ctx);
		const report = await conductor.reconcileOnce(campId, ctx);
		expect(report.status, JSON.stringify(report.reasons)).toBe(
			ReconcileStatus.CONVERGED,
		);
	}
	await deploy("1", { strategy: "all-at-once" });
	await cd.inventory.tick(ctx);
	await cd.rollouts.tick(ctx);
	now += 11 * MINUTE_MS;
	await cd.verification.tick(ctx);
	await cd.rollouts.tick(ctx);
	await cd.promotions.tick(ctx);
	expect((await cd.promotions.list({ campId }))[0]?.state).toBe(
		PromotionState.PROMOTED,
	);
	await writeFile(
		at("pipeline.json"),
		JSON.stringify({
			schemaVersion: "hobo.cd.pipeline/v1",
			name: "shipping",
			bindle: "checkout",
			nodes: [
				{
					name: "live",
					strategy: "ROLLOUT_STRATEGY_CANARY",
					campIds: [campId],
					fromSources: ["origin:manifest"],
					verification: { suites: [{ suite: YARD_SERVING_SUITE }] },
				},
			],
		}),
	);
	const applied = await runCdDeploySubcommand(host, ["pipeline", "apply"], {
		file: at("pipeline.json"),
		format: "json",
	});
	expect(applied.ok, JSON.stringify(applied)).toBe(true);
	now += 11 * MINUTE_MS;
	await deploy("2", { strategy: "canary", pipeline: "shipping", node: "live" });
	await writeFile(at("clock.json"), JSON.stringify(now));
	try {
		await trialSubject(runtime);
	} finally {
		await rm(at("clock.json"));
		await runtime.close();
	}

	const children = new Map<ChildProcess, Promise<void>>();
	const logs: (() => string)[] = [];
	onTestFinished(async ({ task }) => {
		if (task.result?.state === "fail")
			for (const text of logs) console.log(text());
		for (const child of children.keys()) child.kill("SIGKILL");
		await Promise.all(children.values());
		metrics.closeAllConnections();
		metrics.close();
		await probe.close();
		for (const host of hosts) await host.close();
		await rm(home, { recursive: true, force: true });
	});
	const run = (args: readonly string[]) => {
		const child = spawn(process.execPath, [HOBO, ...args], {
			cwd: home,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				HOBO_HOME: home,
				NODE_NO_WARNINGS: "1",
				NODE_EXTRA_CA_CERTS: probe.certificatePath,
				...(speed !== 1 && {
					NODE_OPTIONS: `--import=${CLOCK}`,
					TEST_CLOCK_BASE_MS: String(baseMs),
					TEST_CLOCK_SPEED: String(speed),
				}),
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		const closed = new Promise<void>((resolve) =>
			child.once("close", () => resolve()),
		);
		children.set(child, closed);
		const output = { text: "" };
		logs.push(() => output.text);
		const collect = (chunk: Buffer) => {
			output.text += chunk.toString();
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		return { child, output, closed };
	};
	async function serve() {
		const reservation = createServer();
		const free = await listen(reservation);
		await new Promise((resolve) => reservation.close(resolve));
		const { child, output, closed } = run([
			"serve",
			"cd",
			"--port",
			String(free),
			"--yard",
			station,
		]);
		const url = `http://127.0.0.1:${free}`;
		await vi.waitFor(
			() => {
				if (!output.text.includes("listening")) throw new Error(output.text);
			},
			{ timeout: 30_000, interval: 100 },
		);
		const check = async (wanted: string) => {
			const report = z
				.object({
					checks: z.array(z.object({ name: z.string(), detail: z.string() })),
				})
				.parse(await (await fetch(`${url}/readyz`)).json());
			return report.checks.find(({ name }) => name === wanted)?.detail;
		};
		return {
			child,
			output,
			closed,
			trial: () => check("canary-trial"),
			watch: () => check("release-watch"),
		};
	}
	return {
		faults,
		clock,
		shifts,
		serve,
		seededAtMs: now,
		async open(clock: () => number) {
			const host = await open(clock);
			hosts.push(host);
			return host;
		},
		loseAcknowledgement: () => writeFile(at("lose-acknowledgement"), ""),
		loseHealth: () => writeFile(at("unknown-gate"), ""),
		failGate: () => writeFile(at("fail-gate"), ""),
		passGate: () => rm(at("fail-gate")),
		keepAcknowledgement: () => rm(at("lose-acknowledgement")),
		async hobo(...args: readonly string[]) {
			const { child, output } = run([...args, "--yard", station]);
			const code = await new Promise((resolve) => child.on("close", resolve));
			expect(code, output.text).toBe(0);
			return output.text;
		},
	};
}
