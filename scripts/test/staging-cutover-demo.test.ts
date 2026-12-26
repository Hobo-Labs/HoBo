import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	checkoutApplication,
	checkoutRevision,
} from "#hobo/example-try-site/checkout/application";
import { replayCheckoutEvidence } from "#hobo/example-try-site/checkout-evidence";
import { createCheckoutLedger } from "#hobo/example-try-site/checkout-ledger";
import { captureCheckout, publicEvidence } from "../ops/checkout-evidence.mts";
import {
	type CutoverCommandDeps,
	runCutoverCommand,
} from "../ops/staging-cutover-demo.mts";
import type { CutoverReport } from "../ops/staging-cutover-run.mts";

const start = Date.parse("2026-12-23T12:00:00.000Z");
const hosts = {
	probe: "checkout.shop.example",
	AWS: "aws-origin.checkout.shop.example",
	Cloudflare: "worker-origin.example",
} as const;
const settings = {
	CLOUDFLARE_ZONE_ID: "zone-private",
	CLOUDFLARE_ACCOUNT_ID: "account-private",
	HOBO_STAGING_LOAD_BALANCER_ID: "balancer-private",
	HOBO_STAGING_POOL_AWS: "pool-aws-private",
	HOBO_STAGING_POOL_CLOUDFLARE: "pool-worker-private",
	HOBO_STAGING_PROBE_URL: `https://${hosts.probe}/checkout`,
};
const token = "synthetic-owner-entry";
const poolHosts = new Map<string, "AWS" | "Cloudflare">([
	[settings.HOBO_STAGING_POOL_AWS, "AWS"],
	[settings.HOBO_STAGING_POOL_CLOUDFLARE, "Cloudflare"],
]);

const wait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

const directories: string[] = [];
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "Date"], now: start });
});
afterEach(async () => {
	vi.useRealTimers();
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

interface LoadBalancer {
	readonly name: string;
	readonly proxied?: boolean;
	readonly random_steering: {
		readonly pool_weights: Readonly<Record<string, number>>;
	};
}

function hostedWorld(
	faults: {
		readonly failedProbe?: number;
		readonly unhealthyPool?: string;
		readonly unhealthyAfterWrites?: number;
		readonly unknownHealthReads?: number;
		readonly poolsUnreadable?: boolean;
		readonly edgeKeepsSeed?: boolean;
		readonly interruptAtProbe?: number;
		readonly interruptAtStart?: boolean;
		readonly edgeDown?: boolean;
		readonly edgeDownDuringWrite?: number;
		readonly awsDownAfterWrites?: number;
		readonly rejectedWrite?: number;
		readonly balancerName?: string;
	} = {},
) {
	const checkout = checkoutApplication.entrypoint("web")?.();
	if (!checkout) throw new Error("Checkout requires its web entry point");
	const interrupted = new AbortController();
	const writes: { method: string; url: string }[] = [];
	const credit = new Map<string, number>();
	const served = { probes: 0, requests: 0 };
	let applying = false;
	let healthReads = 0;
	const poolHealthKnown = (reads: number) =>
		reads > (faults.unknownHealthReads ?? 0);
	let balancer: LoadBalancer = {
		name: faults.balancerName ?? hosts.probe,
		random_steering: { pool_weights: {} },
	};
	if (faults.interruptAtStart)
		interrupted.abort(new Error("The run was interrupted by SIGINT"));

	const cloudflare = async (request: Request) => {
		if (request.headers.get("authorization") !== `Bearer ${token}`)
			return Response.json({ success: false }, { status: 403 });
		const pool = /\/pools\/([^/]+)\/health$/u.exec(request.url)?.[1];
		if (pool !== undefined) {
			if (faults.poolsUnreadable)
				return Response.json({ success: false }, { status: 403 });
			return Response.json({
				success: true,
				result: poolHealthKnown(++healthReads)
					? {
							healthy:
								pool !== faults.unhealthyPool ||
								writes.length <= (faults.unhealthyAfterWrites ?? 0),
						}
					: {},
			});
		}
		if (request.method !== "GET") {
			writes.push({ method: request.method, url: request.url });
			if (writes.length === faults.rejectedWrite)
				return Response.json({ success: false }, { status: 503 });
			balancer = await request.json();
			if (writes.length === faults.edgeDownDuringWrite) {
				applying = true;
				await wait(1_500);
				applying = false;
			}
		}
		return Response.json({
			success: true,
			result: {
				id: settings.HOBO_STAGING_LOAD_BALANCER_ID,
				proxied: false,
				...balancer,
			},
		});
	};
	const edge = (request: Request) => {
		served.probes++;
		if (served.probes === faults.interruptAtProbe)
			interrupted.abort(new Error("The run was interrupted by SIGINT"));
		if (
			applying ||
			faults.edgeDown ||
			served.probes === faults.failedProbe ||
			balancer.proxied !== true
		)
			return new Response("unavailable", { status: 502 });
		const weights = Object.entries(balancer.random_steering.pool_weights);
		for (const [pool, weight] of weights)
			credit.set(pool, (credit.get(pool) ?? 0) + weight);
		const [pool = ""] = weights
			.map(([id]) => id)
			.sort((a, b) => (credit.get(b) ?? 0) - (credit.get(a) ?? 0));
		credit.set(pool, (credit.get(pool) ?? 0) - 1);
		const host =
			faults.edgeKeepsSeed || !poolHealthKnown(healthReads)
				? "AWS"
				: poolHosts.get(pool);
		return host === "AWS" && writes.length > (faults.awsDownAfterWrites ?? 99)
			? new Response("unavailable", { status: 502 })
			: checkout(request, host);
	};
	const deps: CutoverCommandDeps = {
		env: settings,
		readOwnerEntry: async () => token,
		fetchImpl: async (input, init) => {
			served.requests++;
			const request = new Request(input, init);
			const { hostname } = new URL(request.url);
			await wait(hostname === "api.cloudflare.com" ? 700 : 50);
			switch (hostname) {
				case "api.cloudflare.com":
					return cloudflare(request);
				case hosts.probe:
					return edge(request);
				case hosts.AWS:
					return checkout(request, "AWS");
				case hosts.Cloudflare:
					return checkout(request, "Cloudflare");
				default:
					throw new Error(`Unexpected request to ${request.url}`);
			}
		},
		now: Date.now,
		pause: wait,
		print: () => undefined,
		printError: () => undefined,
		signal: interrupted.signal,
		holdInterrupts: () => undefined,
	};
	return {
		deps,
		served,
		writes,
		routedWeights: () => balancer.random_steering.pool_weights,
	};
}

async function deployedCheckout(
	overrides: Partial<Parameters<typeof createCheckoutLedger>[1]> = {},
) {
	const directory = await mkdtemp(path.join(tmpdir(), "hobo-cutover-"));
	directories.push(directory);
	const ledger = await createCheckoutLedger(directory, {
		execution: "live",
		stage: "live-test",
		revision: checkoutRevision,
		commit: "0".repeat(40),
		expiresAt: new Date(start + 7_200_000).toISOString(),
		allowanceMicros: 11_000_000,
		targets: [
			{ yard: "AWS", reservedMicros: 8_000_000 },
			{ yard: "Cloudflare", reservedMicros: 3_000_000 },
		],
		...overrides,
	});
	for (const yard of ["AWS", "Cloudflare"] as const)
		await ledger.update(yard, {
			state: "teardown-pending",
			endpoint: `https://${hosts[yard]}/checkout`,
		});
	return directory;
}

async function runHosted(
	world: ReturnType<typeof hostedWorld>,
	directory: string,
	extra: readonly string[] = [],
) {
	const evidence = path.join(directory, "evidence");
	let finished = false;
	const run = runCutoverCommand(
		[
			"--provider=cloudflare",
			"--live",
			`--checkout-state=${directory}`,
			"--allowance-usd=11",
			`--evidence-dir=${evidence}`,
			...extra,
		],
		world.deps,
	).finally(() => {
		finished = true;
	});
	while (!finished) {
		await vi.advanceTimersToNextTimerAsync();
		await nextTurn();
	}
	const exitCode = await run;
	const files = await readdir(evidence).catch(() => []);
	const file = files.find((name) => name.endsWith("-cloudflare.json"));
	const text = file && (await readFile(path.join(evidence, file), "utf8"));
	const report: CutoverReport | undefined = text && JSON.parse(text);
	return { exitCode, text, report };
}

const seedWeights = { [settings.HOBO_STAGING_POOL_AWS]: 1 };

describe("hosted checkout cutover", () => {
	it("shifts one stable URL on budget, refuses at the lower cap and restores the seed route", async () => {
		const world = hostedWorld();
		const { exitCode, text, report } = await runHosted(
			world,
			await deployedCheckout(),
		);

		expect(report?.failure).toBeNull();
		expect(exitCode).toBe(0);
		expect(report).toMatchObject({
			execution: "emulated",
			passed: true,
			sampling: { met: true, required: true },
			decisions: [
				{ capMicros: 5_000_000, selected: "AWS", outcome: "noop" },
				{ capMicros: 5_000_000, selected: "Cloudflare", outcome: "reapplied" },
				{ capMicros: 2_000_000, selected: null, outcome: "denied" },
			],
			availability: { failed: 0 },
			refusals: { countedAsFailures: false, workloadGets: { sentByRunner: 0 } },
			costs: { pricing: "synthetic", billedMicros: null },
			cleanup: { realized: true },
		});
		expect(world.served.probes).toBe(
			(report?.availability.probes ?? 0) +
				(report?.settlingGets ?? 0) +
				(report?.cleanup.gets ?? 0),
		);
		expect(report?.ramp.probes).toBeGreaterThanOrEqual(120);
		expect(
			report?.stages
				.filter(({ stage }) => stage === 10 || stage === 50)
				.every(({ versionA, versionB }) => versionA > 0 && versionB > 0),
		).toBe(true);
		expect(world.routedWeights()).toEqual(seedWeights);
		expect(new Set(world.writes.map(({ method }) => method))).toEqual(
			new Set(["PUT"]),
		);
		for (const value of [
			token,
			...Object.values(settings),
			...Object.values(hosts),
		])
			expect(text).not.toContain(value);
		expect(text).not.toContain("aws-origin");
	});

	it.each([
		{ fault: { failedProbe: 60 }, exitCode: 4, outcome: "rolled-back" },
		{ fault: { edgeDownDuringWrite: 3 }, exitCode: 4, outcome: "rolled-back" },
		{
			fault: { unhealthyPool: settings.HOBO_STAGING_POOL_CLOUDFLARE },
			exitCode: 3,
			outcome: "rolled-back",
		},
		{
			fault: { unknownHealthReads: 999 },
			exitCode: 3,
			outcome: "reconciliation-required",
		},
		{ fault: { edgeKeepsSeed: true }, exitCode: 3, outcome: "rolled-back" },
		{
			fault: { interruptAtProbe: 60 },
			exitCode: 3,
			outcome: "reconciliation-required",
		},
	])(
		"does not pass and restores the seed route after $fault",
		async ({ fault, exitCode, outcome }) => {
			const world = hostedWorld(fault);
			const run = await runHosted(world, await deployedCheckout());
			expect(run.exitCode).toBe(exitCode);
			expect(run.report).toMatchObject({
				passed: false,
				outcome,
				cleanup: { realized: true, served: true },
			});
			expect(world.routedWeights()).toEqual(seedWeights);
		},
	);

	it("rolls back without waiting when the pool turns unhealthy at 50%", async () => {
		const run = await runHosted(
			hostedWorld({
				unhealthyPool: settings.HOBO_STAGING_POOL_CLOUDFLARE,
				unhealthyAfterWrites: 2,
			}),
			await deployedCheckout(),
		);
		expect(run.exitCode).toBe(3);
		expect(run.report?.outcome).toBe("rolled-back");
		const [half] = run.report?.stages.filter(({ stage }) => stage === 50) ?? [];
		expect(half?.probes).toBeLessThan(10);
	});

	it("waits for a pool whose health is not known yet", async () => {
		const run = await runHosted(
			hostedWorld({ unknownHealthReads: 36 }),
			await deployedCheckout(),
		);
		expect(run.exitCode).toBe(0);
		const workerProbes = run.report?.stages
			.filter(({ stage }) => stage === 10)
			.map(({ probes }) => probes);
		expect(workerProbes?.[0]).toBeGreaterThan(41 * 2);
	});

	it("retries the restore after one rejected write", async () => {
		const world = hostedWorld({ rejectedWrite: 5 });
		const { exitCode, report } = await runHosted(
			world,
			await deployedCheckout(),
		);
		expect(exitCode).toBe(0);
		expect(report?.cleanup).toMatchObject({ realized: true, attempts: 2 });
		expect(world.routedWeights()).toEqual(seedWeights);
	});

	it("does not pass when AWS stops answering before the restore", async () => {
		const run = await runHosted(
			hostedWorld({ awsDownAfterWrites: 3 }),
			await deployedCheckout(),
		);
		expect(run.exitCode).toBe(3);
		expect(run.report).toMatchObject({
			outcome: "reapplied",
			availability: { failed: 0 },
			checks: { seedRestored: false },
			cleanup: { realized: true, served: false },
		});
	});

	it("never shifts traffic when the stable URL does not serve the seed route", async () => {
		const world = hostedWorld({ edgeDown: true });
		const run = await runHosted(world, await deployedCheckout());
		expect(run.exitCode).toBe(3);
		expect(run.report).toMatchObject({
			outcome: null,
			cleanup: { realized: true, served: false },
		});
		expect(world.routedWeights()).toEqual(seedWeights);
	});

	it.each([
		{ fault: { balancerName: "other.shop.example" }, exitCode: 2 },
		{ fault: { interruptAtStart: true }, exitCode: 1 },
		{ fault: { poolsUnreadable: true }, exitCode: 2 },
	])("changes no route after $fault", async ({ fault, exitCode }) => {
		const world = hostedWorld(fault);
		const run = await runHosted(world, await deployedCheckout());
		expect(run.exitCode).toBe(exitCode);
		expect(world.writes).toEqual([]);
	});

	it.each([
		{ reason: "another execution", ledger: { execution: "emulated" as const } },
		{ reason: "another revision", ledger: { revision: "checkout-0" } },
		{
			reason: "an expiry during the run",
			ledger: { expiresAt: new Date(start + 3_000_000).toISOString() },
		},
		{ reason: "a small allowance", extra: ["--allowance-usd=10"] },
		{ reason: "too few probes", extra: ["--probes-per-step=39"], exitCode: 1 },
	])("sends nothing for $reason", async ({ ledger, extra, exitCode = 2 }) => {
		const world = hostedWorld();
		const run = await runHosted(world, await deployedCheckout(ledger), extra);
		expect(run.exitCode).toBe(exitCode);
		expect(world.served.requests).toBe(0);
	});
});

async function rehearse(
	flag: string,
	fetchImpl: typeof fetch = globalThis.fetch,
) {
	vi.useRealTimers();
	const directory = await mkdtemp(path.join(tmpdir(), "hobo-cutover-"));
	directories.push(directory);
	const exitCode = await runCutoverCommand(
		[flag, "--probe-interval-ms=5", `--evidence-dir=${directory}`],
		{ ...hostedWorld().deps, env: {}, fetchImpl },
	);
	const files = await readdir(directory);
	const read = (suffix: string) =>
		readFile(
			path.join(directory, files.find((name) => name.endsWith(suffix)) ?? ""),
			"utf8",
		);
	const report: CutoverReport = JSON.parse(await read("-simple.json"));
	const checkpoint = await readFile(
		path.join(directory, report.journal.checkpointFile),
		"utf8",
	);
	return {
		exitCode,
		report,
		newestCheckpoint: createHash("sha256").update(checkpoint).digest("hex"),
	};
}

describe("loopback canary recovery", () => {
	const planId = (percent: number) =>
		`plan:checkout:station:staging:r1:p${percent}`;

	it("traces a failed canary back to the first host", async () => {
		const { exitCode, report, newestCheckpoint } =
			await rehearse("--fail-canary");
		expect(report).toMatchObject({ passed: true, recoveryDenial: null });
		expect(exitCode).toBe(0);
		expect(report.journal.routeWrites.map((write) => write.planId)).toEqual(
			[10, 50, 0].map(planId),
		);
		expect(report.journal.checkpoints.at(-1)).toMatchObject({
			pending: null,
			sha256: newestCheckpoint,
		});
	});

	it("publishes a replayable trace of the shift and of a canary whose process was killed", async () => {
		vi.useRealTimers();
		const deps = { ...hostedWorld().deps, env: {}, fetchImpl: fetch };
		const sampling = ["--probe-interval-ms=5", "--probes-per-step=11"];
		const [budget, recovery] = await Promise.all([
			captureCheckout(deps, sampling),
			captureCheckout(deps, [...sampling, "--stop-canary"]),
		]);
		const text = JSON.stringify(
			publicEvidence(budget, recovery, {
				revision: "0".repeat(40),
				nodeVersion: process.versions.node,
			}),
		);
		const replay = replayCheckoutEvidence(text);
		expect(replay.budget.totals).toMatchObject({
			failed: 0,
			refused: budget.refusals.attempts,
		});
		expect(replay.recovery.totals.failed).toBeGreaterThan(0);
		expect(replay.recovery.fault).toMatchObject({
			kind: "canary-process-stopped",
			recoveryMs: recovery.fault?.recoveryMs,
		});
		expect(text).not.toMatch(/127\.0\.0\.1|https?:|tenant|operator|\/tmp/u);
	});

	it("puts traffic back on the first host when the terminal is interrupted repeatedly", async () => {
		const directory = await mkdtemp(path.join(tmpdir(), "hobo-interrupt-"));
		directories.push(directory);
		const run = spawn(
			process.execPath,
			[
				"--import",
				fileURLToPath(new URL("../lib/ts-loader.mts", import.meta.url)),
				fileURLToPath(
					new URL("../ops/staging-cutover-demo.mts", import.meta.url),
				),
				"--probe-interval-ms=100",
				"--probes-per-step=41",
				`--evidence-dir=${directory}`,
			],
			{ detached: true, stdio: ["ignore", "pipe", "ignore"] },
		);
		const exited = once(run, "exit");
		const interrupt = () => {
			if (run.pid) process.kill(-run.pid, "SIGINT");
		};
		let interrupts: NodeJS.Timeout | undefined;
		run.once("exit", () => clearInterval(interrupts));
		for await (const line of createInterface({ input: run.stdout })) {
			if (line.startsWith("  fact:")) interrupts ??= setInterval(interrupt, 10);
			if (line.startsWith("evidence:")) clearInterval(interrupts);
		}
		expect(await exited).toEqual([3, null]);
		const name = (await readdir(directory)).find((file) =>
			file.endsWith("-simple.json"),
		);
		if (!name) throw new Error("The interrupted run wrote no report");
		expect(
			JSON.parse(await readFile(path.join(directory, name), "utf8")),
		).toMatchObject({
			failure: "The run was interrupted by SIGINT",
			availability: { failed: 0 },
			cleanup: { realized: true, served: true },
		});
	}, 30_000);

	it("ends a denied-recovery run whose canary fails before the injected fault", async () => {
		let readinessChecks = 0;
		const { exitCode, report } = await rehearse(
			"--deny-recovery",
			async (input, init) =>
				init?.method === "HEAD" && ++readinessChecks === 3
					? new Response(null, { status: 503 })
					: fetch(input, init),
		);
		expect(exitCode).toBe(3);
		expect(report).toMatchObject({
			passed: false,
			failure: expect.stringContaining("stage 10"),
			recoveryDenial: { routeWritesBefore: 1, routeWritesAfter: 0 },
			cleanup: { realized: true, served: true },
		});
	});

	it("leaves a denied recovery pending, also after a restart, without another write", async () => {
		const { exitCode, report, newestCheckpoint } =
			await rehearse("--deny-recovery");
		expect(report).toMatchObject({
			passed: true,
			outcome: "reconciliation-required",
			fault: { percent: 50, recoveryMs: null },
			recoveryDenial: {
				planId: planId(0),
				routeWritesBefore: 2,
				routeWritesAfter: 0,
				outcomeAfterRestart: "reconciliation-required",
			},
			cleanup: { realized: true, served: true },
		});
		expect(exitCode).toBe(0);
		expect(report.journal.routeWrites.map((write) => write.planId)).toEqual(
			[10, 50].map(planId),
		);
		const versions = report.journal.checkpoints.map(
			({ stateVersion }) => stateVersion,
		);
		expect(versions).toEqual(versions.map((_, index) => index + 1));
		expect(report.journal.checkpoints.at(-1)).toMatchObject({
			pending: { planId: planId(0), phase: "restore", percent: 0 },
			sha256: newestCheckpoint,
		});
	});
});
