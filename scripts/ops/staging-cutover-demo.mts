import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import path from "node:path";
import process from "node:process";
import { setTimeout as pauseFor } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { OwnerChannel } from "#hobo/ci-cli";
import {
	parseRoutingPlan,
	parseRoutingPlanId,
	type RoutingPlan,
	type RoutingPlanId,
	type TrafficRoutingPort,
} from "#hobo/core";
import { guardLoopbackRequests } from "#hobo/core/loopback";
import { checkoutRevision } from "#hobo/example-try-site/checkout/application";
import {
	createCloudflareTrafficRouting,
	createSimpleTrafficRouting,
} from "#hobo/fleet-connectivity";
import { argvOperand } from "../lib/argv-operand.mts";
import {
	type CutoverBinding,
	type CutoverReport,
	type CutoverRuntime,
	cutoverPlanIds,
	destinationId,
	incumbentId,
	longestRunMs,
	meetsLiveSampling,
	runCutover,
} from "./staging-cutover-run.mts";

const microsPerDollar = 1_000_000;
const tokenEntry = "CLOUDFLARE_API_TOKEN";
const cloudflareApi = "https://api.cloudflare.com/client/v4";
const cloudflareTimeoutMs = 15_000;

export interface CutoverCommandDeps extends CutoverRuntime {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly readOwnerEntry: (name: string) => Promise<string | undefined>;
	readonly printError: (line: string) => void;
	readonly holdInterrupts: () => void;
}

class CutoverRefusal extends Error {
	readonly exitCode: number;

	constructor(message: string, exitCode: number) {
		super(message);
		this.exitCode = exitCode;
	}
}

function parseCommand(argv: readonly string[], env: CutoverCommandDeps["env"]) {
	const { values } = parseArgs({
		args: argv.filter((argument) => argument !== "--"),
		options: {
			provider: {
				type: "string",
				default: env.HOBO_STAGING_PROVIDER ?? "simple",
			},
			live: { type: "boolean", default: false },
			"checkout-state": { type: "string" },
			"allowance-usd": { type: "string" },
			"probe-interval-ms": { type: "string", default: "1000" },
			"probes-per-step": { type: "string" },
			"fail-canary": { type: "boolean", default: false },
			"deny-recovery": { type: "boolean", default: false },
			"stop-canary": { type: "boolean", default: false },
			"evidence-dir": {
				type: "string",
				default: path.join(".hobo", "staging-cutover"),
			},
		},
	});
	const { provider } = values;
	if (
		provider !== "simple" &&
		provider !== "vercel" &&
		provider !== "cloudflare"
	)
		throw new CutoverRefusal(
			`unknown --provider=${provider} (simple | vercel | cloudflare)`,
			1,
		);
	const probeIntervalMs = Number(values["probe-interval-ms"]);
	const probesPerStep = Number(
		values["probes-per-step"] ?? (provider === "simple" ? "2" : "41"),
	);
	if (
		!Number.isInteger(probeIntervalMs) ||
		probeIntervalMs < 1 ||
		probeIntervalMs > 10_000 ||
		!Number.isInteger(probesPerStep) ||
		probesPerStep < 2 ||
		probesPerStep > 120
	)
		throw new CutoverRefusal(
			"probe interval or sample count is outside the supported range",
			1,
		);
	const denyRecovery = values["deny-recovery"];
	const stopCanary = values["stop-canary"];
	const failCanary = values["fail-canary"] || denyRecovery;
	if (provider !== "simple" && (failCanary || stopCanary))
		throw new CutoverRefusal(
			"--fail-canary, --deny-recovery and --stop-canary require the loopback rehearsal",
			1,
		);
	if (failCanary && stopCanary)
		throw new CutoverRefusal(
			"--stop-canary cannot be combined with --fail-canary or --deny-recovery",
			1,
		);
	if (
		provider !== "simple" &&
		!meetsLiveSampling({ probeIntervalMs, probesPerStep })
	)
		throw new CutoverRefusal(
			"a hosted run needs one probe per second and at least 40 probes per step",
			1,
		);
	return {
		provider,
		live: values.live,
		checkoutState: values["checkout-state"],
		allowanceMicros: Math.round(
			Number(values["allowance-usd"] ?? "NaN") * microsPerDollar,
		),
		probeIntervalMs,
		probesPerStep,
		canaryFault: stopCanary ? "stop" : failCanary ? "readiness" : null,
		denyRecovery,
		evidenceDir: values["evidence-dir"],
	} as const;
}

type CutoverCommand = ReturnType<typeof parseCommand>;
type PrivateBinding = CutoverBinding & {
	readonly privateValues: readonly string[];
};

const ownerChannel: OwnerChannel = {
	async openUrl(url, message) {
		process.stderr.write(`${message}\n${url}\n`);
	},
	async captureSecret() {
		return undefined;
	},
	holds() {
		return false;
	},
};

async function readOwnerEntry(name: string): Promise<string | undefined> {
	const session = await import("#hobo/cli/owner-store-session");
	const ci = await import("#hobo/ci-cli");
	const ref = `${session.OWNER_CREDENTIAL_SCHEME}${name}`;
	const sessions = session.createOwnerStoreSessions({
		signIn: session.ownerChannelSignIn({
			owner: ownerChannel,
			deps: {
				runCommand: ci.machineRunner(),
				which: (bin) => ci.whichOnPath(bin),
			},
		}),
	});
	const cwd = process.cwd();
	try {
		const established = await sessions.establish(cwd, "cd");
		return established.status === "established"
			? (
					await sessions.credentials(cwd, "cd").resolve(ref, "staging-cutover")
				).token?.trim()
			: undefined;
	} catch {
		return undefined;
	} finally {
		await sessions.close();
	}
}

function listen(
	handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Promise<Readonly<{ server: Server; url: string }>> {
	const server = createServer(guardLoopbackRequests(handler));
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!(address instanceof Object))
				throw new Error("The loopback server did not bind a port");
			resolve({ server, url: `http://127.0.0.1:${address.port}` });
		});
	});
}

const closeServer = (server: Server) =>
	new Promise<void>((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
	});

const sampleHeader = "x-hobo-fixture-sample";

async function startTarget(version: string, onGet: () => void) {
	const target = fork(
		fileURLToPath(new URL("./checkout-target.mts", import.meta.url)),
		[argvOperand(version)],
		{
			detached: true,
			execArgv: [],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		},
	);
	const url = await new Promise<string>((resolve, reject) => {
		target.once("error", reject);
		target.once("exit", () =>
			reject(new Error(`Checkout target ${version} did not start`)),
		);
		target.on("message", (message: { port?: number; served?: number }) => {
			if (message.port) resolve(`http://127.0.0.1:${message.port}`);
			else onGet();
		});
	});
	return { target, url };
}

async function stopTarget(target: ChildProcess) {
	if (target.exitCode !== null || target.signalCode !== null) return;
	const exited = once(target, "exit");
	target.kill("SIGKILL");
	await exited;
}

async function bindLoopback(): Promise<PrivateBinding> {
	let served = 0;
	const started = await Promise.allSettled(
		["A", "B"].map((version) => startTarget(version, () => served++)),
	);
	const targets = started.flatMap((result) =>
		result.status === "fulfilled" ? [result.value] : [],
	);
	const [backendA, backendB] = targets;
	if (!backendA || !backendB) {
		await Promise.all(targets.map(({ target }) => stopTarget(target)));
		throw new Error("Both checkout targets must start");
	}

	const port = createSimpleTrafficRouting();
	let activePlanId: RoutingPlanId | undefined;
	const proxy = await listen(async (req, res) => {
		try {
			if (!activePlanId) throw new Error("no active routing plan");
			const target = port.select(
				activePlanId,
				String(req.headers[sampleHeader] ?? req.url ?? "/"),
			);
			if (!target?.endpoint) throw new Error("no routable backend");
			const upstream = await fetch(target.endpoint);
			res.writeHead(upstream.status);
			res.end(await upstream.text());
		} catch (error) {
			res.writeHead(502);
			res.end(String(error));
		}
	});
	return {
		provider: "simple",
		execution: "local-loopback",
		port: {
			provider: port.provider,
			status: port.status.bind(port),
			async apply(plan) {
				const result = await port.apply(plan);
				activePlanId = plan.planId;
				return result;
			},
		},
		endpoints: {
			[incumbentId]: `${backendA.url}/checkout`,
			[destinationId]: `${backendB.url}/checkout`,
		},
		probeUrl: `${proxy.url}/checkout`,
		deployedCommit: null,
		spend: null,
		probeHeaders: (sample) => ({ [sampleHeader]: String(sample) }),
		workloadGets: () => served,
		stopCanary: () => stopTarget(backendB.target),
		privateValues: [],
		async close() {
			await Promise.all([
				closeServer(proxy.server),
				...targets.map(({ target }) => stopTarget(target)),
			]);
		},
	};
}

function publicHttps(value: string, name: string) {
	const url = URL.parse(value);
	if (
		url?.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.port ||
		/(?:^|\.)localhost$|^\[|^[\d.]+$/u.test(url.hostname)
	)
		throw new CutoverRefusal(
			`${name} must be a public HTTPS URL without credentials, a port, a query or a fragment`,
			2,
		);
	return url;
}

async function readDeployment(directory: string, finishBy: number) {
	const { openCheckoutLedger } = await import(
		"#hobo/example-try-site/checkout-ledger"
	);
	const ledger = await openCheckoutLedger(directory);
	const { value } = ledger;
	const endpointOf = (yard: string) => {
		const target = ledger.target(yard);
		if (target.state !== "teardown-pending" || !target.endpoint)
			throw new CutoverRefusal(
				`The checkout state has no deployed ${yard} endpoint`,
				2,
			);
		return publicHttps(target.endpoint, `The ${yard} endpoint`).href;
	};
	if (value.execution !== "live")
		throw new CutoverRefusal(
			`The checkout state records a ${value.execution} run, not a live one`,
			2,
		);
	if (value.revision !== checkoutRevision)
		throw new CutoverRefusal(
			`The checkout state records revision ${value.revision}, not ${checkoutRevision}`,
			2,
		);
	if (value.expiresAt === null || !(Date.parse(value.expiresAt) > finishBy))
		throw new CutoverRefusal(
			`The checkout targets expire before the run could finish at ${new Date(finishBy).toISOString()}`,
			2,
		);
	return {
		commit: value.commit,
		endpoints: {
			[incumbentId]: endpointOf("AWS"),
			[destinationId]: endpointOf("Cloudflare"),
		},
		reservedMicros: value.targets.reduce(
			(total, { reservedMicros }) => total + reservedMicros,
			0,
		),
	};
}

function asHostname(
	port: TrafficRoutingPort,
	hostname: string,
): TrafficRoutingPort {
	return {
		provider: port.provider,
		status: port.status.bind(port),
		apply: (plan: RoutingPlan) =>
			port.apply(
				parseRoutingPlan(
					JSON.parse(
						JSON.stringify({
							...plan,
							intent: { ...plan.intent, service: hostname },
						}),
					),
				),
			),
	};
}

async function saveLoadBalancer(
	url: string,
	hostname: string,
	{
		apiToken,
		evidenceDir,
		fetchImpl,
	}: Readonly<{
		apiToken: string;
		evidenceDir: string;
		fetchImpl: typeof fetch;
	}>,
) {
	const response = await fetchImpl(url, {
		headers: { authorization: `Bearer ${apiToken}` },
	});
	const body = response.ok ? await response.json() : undefined;
	if (body?.success !== true)
		throw new CutoverRefusal(
			`Cloudflare did not return the load balancer (HTTP ${response.status})`,
			2,
		);
	if (body.result?.name !== hostname)
		throw new CutoverRefusal(
			"HOBO_STAGING_LOAD_BALANCER_ID does not serve the HOBO_STAGING_PROBE_URL hostname",
			2,
		);
	mkdirSync(evidenceDir, { recursive: true });
	const file = path.join(evidenceDir, `load-balancer-${randomUUID()}.json`);
	writeAtomically(file, JSON.stringify(body.result, null, "\t"));
	return file;
}

async function bindCloudflare(
	command: CutoverCommand,
	deps: CutoverCommandDeps,
): Promise<PrivateBinding> {
	if (!command.live)
		throw new CutoverRefusal(
			"the cloudflare lane changes a live route; pass --live to allow it",
			2,
		);
	const missing: string[] = [];
	const required = (name: string, value: string | undefined) => {
		const trimmed = value?.trim();
		if (!trimmed) missing.push(name);
		return trimmed ?? "";
	};
	const setting = (name: string) => required(name, deps.env[name]);
	const state = required("--checkout-state", command.checkoutState);
	if (!Number.isSafeInteger(command.allowanceMicros))
		missing.push("--allowance-usd");
	const zoneId = setting("CLOUDFLARE_ZONE_ID");
	const accountId = setting("CLOUDFLARE_ACCOUNT_ID");
	const loadBalancerId = setting("HOBO_STAGING_LOAD_BALANCER_ID");
	const poolA = setting("HOBO_STAGING_POOL_AWS");
	const poolB = setting("HOBO_STAGING_POOL_CLOUDFLARE");
	const probe = setting("HOBO_STAGING_PROBE_URL");
	const refuseMissing = () => {
		if (missing.length > 0)
			throw new CutoverRefusal(
				`the cloudflare lane is gated; missing: ${missing.join(", ")}`,
				2,
			);
	};
	refuseMissing();
	const apiToken = required(
		`owner://${tokenEntry}`,
		await deps.readOwnerEntry(tokenEntry),
	);
	refuseMissing();
	if (poolA === poolB)
		throw new CutoverRefusal("each checkout target needs its own pool", 2);
	const probeUrl = publicHttps(probe, "HOBO_STAGING_PROBE_URL");
	if (probeUrl.pathname !== "/checkout")
		throw new CutoverRefusal("HOBO_STAGING_PROBE_URL must end in /checkout", 2);
	const deployment = await readDeployment(
		state,
		deps.now() + longestRunMs(command),
	);
	if (command.allowanceMicros < deployment.reservedMicros)
		throw new CutoverRefusal(
			`--allowance-usd must cover the ${deployment.reservedMicros / microsPerDollar} USD reserved for the checkout targets`,
			2,
		);
	const pools = { [incumbentId]: poolA, [destinationId]: poolB };
	const boundedFetch: typeof fetch = (input, init) =>
		deps.fetchImpl(input, {
			...init,
			signal: AbortSignal.timeout(cloudflareTimeoutMs),
		});
	const saved = await saveLoadBalancer(
		`${cloudflareApi}/zones/${encodeURIComponent(zoneId)}/load_balancers/${encodeURIComponent(loadBalancerId)}`,
		probeUrl.hostname,
		{ apiToken, evidenceDir: command.evidenceDir, fetchImpl: boundedFetch },
	);
	deps.print(`previous load balancer settings: ${saved}`);
	const routing = createCloudflareTrafficRouting({
		apiBase: cloudflareApi,
		apiToken,
		zoneId,
		accountId,
		healthChecksConfigured: true,
		proxied: true,
		poolIdsByBackend: pools,
		loadBalancerIdsByPlan: Object.fromEntries(
			cutoverPlanIds.map((planId) => [planId, loadBalancerId]),
		),
		fetchImpl: boundedFetch,
	});
	const unreadable = (
		await routing.observeHealth(parseRoutingPlanId(cutoverPlanIds[0]), pools)
	).flatMap(({ notes = [] }) => notes);
	if (unreadable.length > 0)
		throw new CutoverRefusal(
			`Cloudflare did not return the health of both pools: ${unreadable.join("; ")}`,
			2,
		);
	return {
		provider: "cloudflare",
		execution: deps.fetchImpl === globalThis.fetch ? "live" : "emulated",
		port: asHostname(routing, probeUrl.hostname),
		endpoints: deployment.endpoints,
		probeUrl: probeUrl.href,
		deployedCommit: deployment.commit,
		spend: {
			allowanceMicros: command.allowanceMicros,
			reservedMicros: deployment.reservedMicros,
		},
		poolHealthy: async (planId, backendId) =>
			(await routing.observeHealth(planId, pools)).find(
				(observation) => observation.backendId === backendId,
			) ?? {},
		privateValues: [
			apiToken,
			zoneId,
			accountId,
			loadBalancerId,
			poolA,
			poolB,
			probeUrl.hostname,
			...Object.values(deployment.endpoints).map(
				(endpoint) => new URL(endpoint).hostname,
			),
		],
		async close() {},
	};
}

async function bind(
	command: CutoverCommand,
	deps: CutoverCommandDeps,
): Promise<PrivateBinding> {
	if (command.provider === "simple") return bindLoopback();
	if (command.provider === "cloudflare") return bindCloudflare(command, deps);
	throw new CutoverRefusal(
		"the vercel lane is blocked: a rolling release reports partial until it completes, so it cannot hold the single-backend route a run starts from and returns to",
		2,
	);
}

function writeAtomically(file: string, contents: string) {
	const temporary = `${file}.tmp`;
	writeFileSync(temporary, contents, { mode: 0o600, flush: true });
	renameSync(temporary, file);
}

function writeEvidence(
	directory: string,
	report: CutoverReport,
	privateValues: readonly string[],
) {
	const file = path.join(
		directory,
		`${report.startedAt.replace(/[:.]/gu, "-")}-${report.provider}.json`,
	);
	writeAtomically(
		file,
		`${[...privateValues]
			.sort((a, b) => b.length - a.length)
			.reduce(
				(text, value) => text.replaceAll(value, "[private]"),
				JSON.stringify(report, null, "\t"),
			)}\n`,
	);
	return file;
}

export async function runCutoverCommand(
	argv: readonly string[],
	deps: CutoverCommandDeps,
): Promise<number> {
	try {
		const command = parseCommand(argv, deps.env);
		const binding = await bind(command, deps);
		deps.holdInterrupts();
		try {
			mkdirSync(command.evidenceDir, { recursive: true });
			const checkpointFile = `checkpoint-${randomUUID()}.json`;
			deps.print(
				`staging-cutover: provider=${binding.provider} execution=${binding.execution} interval=${command.probeIntervalMs}ms`,
			);
			const report = await runCutover(
				binding,
				{
					probeIntervalMs: command.probeIntervalMs,
					probesPerStep: command.probesPerStep,
					canaryFault: command.canaryFault,
					denyRecovery: command.denyRecovery,
					checkpointFile,
					saveCheckpoint: (contents) =>
						writeAtomically(
							path.join(command.evidenceDir, checkpointFile),
							contents,
						),
					loadCheckpoint: () =>
						readFileSync(
							path.join(command.evidenceDir, checkpointFile),
							"utf8",
						),
				},
				deps,
			);
			if (!report.cleanup.realized)
				deps.printError(
					"staging-cutover: THE ROUTE WAS NOT RESTORED. Set the load balancer back to the AWS pool by hand before removing any target.",
				);
			else if (!report.cleanup.served)
				deps.printError(
					"staging-cutover: the route is back on AWS, but the stable URL does not answer from it",
				);
			deps.print(
				`evidence: ${writeEvidence(command.evidenceDir, report, binding.privateValues)}`,
			);
			deps.print(
				`probes: ${report.availability.probes} sent, ${report.availability.failed} failed; ${report.refusals.attempts} budget refusals`,
			);
			if (report.passed) {
				deps.print(`staging-cutover: passed (${report.execution})`);
				return 0;
			}
			const unmet = Object.entries(report.checks)
				.filter(([, met]) => !met)
				.map(([name]) => name);
			if (report.sampling.required && !report.sampling.met)
				unmet.push("sampling");
			throw new CutoverRefusal(
				`the run did not pass: ${report.failure ?? unmet.join(", ")}`,
				report.availability.failed > 0 ? 4 : 3,
			);
		} finally {
			await binding.close();
		}
	} catch (error) {
		deps.printError(
			`staging-cutover: ${error instanceof Error ? error.message : String(error)}`,
		);
		return error instanceof CutoverRefusal ? error.exitCode : 1;
	}
}

export function processDeps(): CutoverCommandDeps {
	const interrupted = new AbortController();
	for (const stream of [process.stdout, process.stderr])
		stream.on("error", () => undefined);
	return {
		env: process.env,
		readOwnerEntry,
		fetchImpl: globalThis.fetch,
		now: Date.now,
		pause: (ms) => pauseFor(ms),
		print: (line) => console.log(line),
		printError: (line) => console.error(line),
		signal: interrupted.signal,
		holdInterrupts() {
			for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
				process.on(name, () =>
					interrupted.abort(new Error(`The run was interrupted by ${name}`)),
				);
		},
	};
}

if (import.meta.main)
	process.exitCode = await runCutoverCommand(
		process.argv.slice(2),
		processDeps(),
	);
