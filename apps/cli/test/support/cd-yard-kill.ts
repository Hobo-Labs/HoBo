import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CD_DEFAULTS, CD_EVENTS, CD_STREAMS } from "@hobo/cd-core";
import { repoPath } from "@hobo/repo-root";
import type { TestContext } from "vitest";
import { z } from "zod";
import type { ManagedRelease } from "../../src/_generated/cue/controller/types.js";
import { runCdReleaseCommand } from "../../src/cd-release-cli.js";
import type { CdReleaseClient } from "../../src/cd-release-session.js";
import { isJsonObject, parseJsonObject } from "../../src/json.js";
import {
	app,
	hash,
	live,
	type Release,
	retainedYard,
	roles,
	station,
	tenant,
	yardOperator,
} from "./cd-yard-fixture.js";
import type { HostCommand } from "./cd-yard-host.js";
import type { StopPoint } from "./stop-after-commit.js";

const file = (url: URL) => fileURLToPath(url);
const hostFile = file(new URL("./cd-yard-host.ts", import.meta.url));
const stopModule = new URL("./stop-after-commit.ts", import.meta.url).href;
const hobo = file(new URL("../../dist/bin/hobo.js", import.meta.url));
const loaders = [
	repoPath(import.meta.url, "scripts/lib/ts-loader.mts"),
	repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
].flatMap((path) => ["--import", path]);
const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();

type Point = Omit<StopPoint, "marker">;
type Verb = "execute" | "recover";
export type Plan = Awaited<
	ReturnType<ReturnType<typeof yardOperator>["prepare"]>
>;

const followStream = `cd-release-follow-${hash(JSON.stringify([tenant, app]))}`;
const campEvent = (type: string): Point => ({
	type,
	stream: CD_STREAMS.campSpec(live),
});
export const stopAt = {
	beforeSending: {
		type: "release.OperationIntent",
		stream: "cd-operation-",
	},
	promotionRequested: {
		type: CD_EVENTS.EnvPromoteRequested,
		stream: CD_STREAMS.promotion(""),
	},
	deltaOpened: campEvent(CD_EVENTS.DeltaOpened),
	setCreated: campEvent(CD_EVENTS.SetCreated),
};
const claimExpiredMs = 31_000;
const followerExpiredMs = 125_000;
const realWait = process.env.HOBO_TEST_REAL_WAIT === "1";
export const timeout = realWait ? 1_200_000 : 240_000;

function selfSigned(home: string) {
	const key = join(home, "tls-key.pem");
	const cert = join(home, "tls-cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-nodes",
			"-days",
			"2",
			"-subj",
			"/CN=127.0.0.1",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdio: "ignore" },
	);
	return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

// A raw listening TCP handle that no JS server reads from, so this process never
// accepts on it. It keeps the port reserved for the whole test, and each host
// child inherits it (as fd 3) and serves HTTPS on it. The port is therefore
// never released between picking it and a host using it, even across host
// kills and restarts.
type RawTcpHandle = Readonly<{
	fd: number;
	bind(address: string, port: number): number;
	listen(backlog: number): number;
	getsockname(out: { port?: number }): number;
	close(): void;
}>;
type TcpWrap = Readonly<{
	TCP: new (kind: number) => RawTcpHandle;
	constants: Readonly<{ SERVER: number }>;
}>;

function holdPort() {
	// SAFETY: Node's internal TCP wrapper; SERVER is its listening-socket kind.
	const tcp = process.binding("tcp_wrap") as TcpWrap;
	const handle = new tcp.TCP(tcp.constants.SERVER);
	const bound = handle.bind("127.0.0.1", 0);
	if (bound !== 0) throw new Error(`Could not bind a Yard test port: ${bound}`);
	const listening = handle.listen(511);
	if (listening !== 0)
		throw new Error(`Could not listen on the Yard test port: ${listening}`);
	const address: { port?: number } = {};
	handle.getsockname(address);
	return { port: z.number().parse(address.port), fd: handle.fd, handle };
}

const secureFetch =
	(ca: string): NonNullable<CdReleaseClient["fetch"]> =>
	async (input, init) => {
		const asked = new Request(input, init);
		const body = Buffer.from(await asked.arrayBuffer());
		return new Promise((resolve, reject) => {
			const sent = request(
				asked.url,
				{
					method: asked.method,
					ca,
					headers: Object.fromEntries(asked.headers),
				},
				(answer) => {
					const parts: Buffer[] = [];
					answer.on("data", (part) => parts.push(part));
					answer.on("end", () =>
						resolve(
							new Response(Buffer.concat(parts), {
								status: answer.statusCode ?? 500,
								headers: {
									"content-type": String(answer.headers["content-type"]),
								},
							}),
						),
					);
				},
			);
			sent.on("error", reject);
			sent.end(body);
		});
	};

export async function killableYard(
	{ expect, onTestFinished }: TestContext,
	hosts = 3,
) {
	const home = await mkdtemp(join(tmpdir(), "yard-kill-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const time = { now: Date.now() };
	const clock = () => {
		const aheadMs = time.now - Date.now();
		return {
			aheadMs,
			stop() {
				time.now = Math.max(time.now, Date.now() + aheadMs);
			},
		};
	};
	const fixture = await retainedYard(home, () => time.now);
	const operator = yardOperator(fixture, time);
	onTestFinished(() => operator.runtime.close());
	const held = holdPort();
	onTestFinished(() => held.handle.close());
	const port = held.port;
	const origin = `https://127.0.0.1:${port}`;
	const tls = selfSigned(home);
	const session = (actor: string) => `${actor}-session-`.padEnd(48, "x");

	function start(args: readonly string[]) {
		const child = spawn(process.execPath, args, {
			cwd: home,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				HOBO_HOME: home,
				HOBO_STATION: station,
				HOBO_TENANT: tenant,
				HOBO_CD_TICK_MS: "200",
				NODE_COMPILE_CACHE: join(home, "compiled"),
				NODE_NO_WARNINGS: "1",
			},
			stdio: ["pipe", "pipe", "pipe", held.fd],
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
		const output = () => `${stdout}\n${stderr}`;
		return {
			child,
			closed,
			output,
			json: () => parseJsonObject(stdout),
			async until(ready: () => boolean) {
				await Promise.race([
					expect.poll(ready, { timeout: 60_000 }).toBe(true),
					closed.then(() => {
						if (!ready()) throw new Error(`Stopped too early: ${output()}`);
					}),
				]);
			},
			async kill() {
				child.kill("SIGKILL");
				expect(await closed).toBe("SIGKILL");
			},
		};
	}

	function writeVault(active: ManagedRelease) {
		const secrets = {
			HOBO_CD_RELEASE_CONTROLLER: JSON.stringify({ v: 1, tenant, active }),
			HOBO_CD_OPERATOR_HOST: JSON.stringify({
				v: 1,
				tenant,
				audience: "cd-operator",
				origin,
				grants: [...roles].map(([actor, role]) => ({
					actor,
					role,
					sessionDigest: hash(session(actor)),
					apps: [app],
					issuedAt: time.now,
					expiresAt: time.now + 890_000,
				})),
			}),
			HOBO_CD_OPERATOR_TLS_KEY: tls.key,
			HOBO_CD_OPERATOR_TLS_CERT: tls.cert,
			HOBO_CD_SVID_SIGNING_KEY: signingKey,
			HOBO_CD_OPERATOR_CURSOR_KEY: "ab".repeat(32),
		};
		writeFileSync(join(home, "vault.json"), JSON.stringify(secrets), {
			mode: 0o600,
		});
	}

	let markers = 0;
	const stopping = (point: Point) => {
		const marker = join(home, `stopped-${markers++}`);
		return { point: { ...point, marker }, hit: () => existsSync(marker) };
	};
	const pass = (ms: number) => {
		time.now = Math.max(time.now, Date.now()) + ms;
	};
	const standBy = () => start([...loaders, hostFile]);
	const waiting = Array.from({ length: hosts }, standBy);
	const expire = async (ms: number, advance = pass) => {
		if (!realWait) return advance(ms);
		const waited = clock();
		await setTimeout(ms);
		waited.stop();
	};
	async function host(plan: Plan, stop?: Point) {
		writeVault(plan.active);
		const running = waiting.shift() ?? standBy();
		const stopped = stop && stopping(stop);
		let current = clock();
		const command: HostCommand = {
			aheadMs: current.aheadMs,
			port,
			...(stopped && { stop: stopped.point }),
		};
		running.child.stdin.write(`${JSON.stringify(command)}\n`);
		await running.until(() => running.output().includes(origin));
		return {
			...running,
			stopped: () => stopped?.hit() === true,
			pass(ms: number) {
				current.stop();
				pass(ms);
				current = clock();
				running.child.stdin.write(
					`${JSON.stringify({ aheadMs: current.aheadMs })}\n`,
				);
			},
			async kill() {
				await running.kill();
				current.stop();
			},
		};
	}
	async function submit(plan: Plan, verb: Verb, key: string) {
		const actor = verb === "execute" ? "executor" : "responder";
		const result = await runCdReleaseCommand(
			[
				verb,
				"--app",
				app,
				"--subject",
				plan.active.releaseId,
				"--plan-digest",
				plan.planDigest,
				"--expected-version",
				"2",
				"--idempotency-key",
				`${key}-${plan.active.generation}`,
				"--reason",
				"Process stop trial",
				"--reviewed",
				"--json",
			],
			{
				cwd: home,
				env: {},
				credentials: {
					resolve: async () => ({
						token: JSON.stringify({ origin, token: session(actor) }),
					}),
				},
				fetch: secureFetch(tls.cert),
			},
		);
		return parseJsonObject(result.stdout)?.reason;
	}
	async function followed(plan: Plan) {
		let last: string | undefined;
		let runs = 0;
		for await (const { type, data } of operator.runtime.store.read(
			followStream,
		)) {
			if (!isJsonObject(data) || data.generation !== plan.active.generation)
				continue;
			if (type === "release.ObservationRunning") runs++;
			last = type === "release.ObservationStopped" ? String(data.reason) : type;
		}
		return runs ? last : undefined;
	}
	const waitFor = (plan: Plan, state: RegExp) =>
		expect
			.poll(() => followed(plan), { timeout: 60_000, interval: 50 })
			.toMatch(state)
			.then(() => followed(plan));
	const ended = (plan: Plan) => waitFor(plan, /^(?!release\.)/u);

	return {
		...fixture,
		operator,
		claimExpires: () => expire(claimExpiredMs),
		host,
		submit,
		ended,
		sent() {
			const path = join(home, "provider.jsonl");
			return existsSync(path)
				? readFileSync(path, "utf8").trim().split("\n").length
				: 0;
		},
		sets: () => operator.runtime.cd.desired.history(live),
		async ship(release: Release, from: string, verified = true) {
			const plan = await operator.prepare(release, live, from);
			expect((await plan.act("execute", "executor", "ship")).reason).toBe(
				"ACCEPTED",
			);
			if (verified) {
				pass(CD_DEFAULTS.verificationWindowMs);
				expect((await plan.act("execute", "executor", "verify")).reason).toBe(
					"ACCEPTED",
				);
			}
			const shipped = await plan.read();
			if (shipped?.buildId !== release.buildId)
				throw new Error("The release did not land");
			return shipped.setId;
		},
		async killDuring(plan: Plan, verb: Verb, point: Point) {
			const holder = await host(plan, point);
			expect(await submit(plan, verb, "first")).toBe("ACCEPTED");
			await holder.until(holder.stopped);
			await holder.kill();
		},
		async waiting(plan: Plan, verb: Verb) {
			const running = await host(plan);
			expect(await submit(plan, verb, "waiting")).toBe("ACCEPTED");
			await waitFor(plan, /Scheduled$/u);
			return {
				claimExpires: () => expire(claimExpiredMs, running.pass),
				ended: () => ended(plan),
			};
		},
		async resubmitted(plan: Plan, verb: Verb) {
			await expire(followerExpiredMs);
			const survivor = await host(plan);
			const stopped = await ended(plan);
			const reason = await submit(plan, verb, "again");
			await survivor.kill();
			return { stopped, reason };
		},
		async replace(release: Release, from: string) {
			const plan = await operator.prepare(release, live, from);
			const survivor = await host(plan);
			expect(await submit(plan, "execute", "replace")).toBe("ACCEPTED");
			await waitFor(plan, /Scheduled$|^(?!release\.)/u);
			return {
				async settled() {
					survivor.pass(CD_DEFAULTS.verificationWindowMs);
					return ended(plan);
				},
			};
		},
		async rollBack(setId: string, key: string, stop?: Point) {
			const stopped = stop && stopping(stop);
			const current = clock();
			const setup = `const now = Date.now; Date.now = () => now() + ${current.aheadMs};`;
			const imported = stopped
				? `import { stopAfterCommit } from ${JSON.stringify(stopModule)}; stopAfterCommit(${JSON.stringify(stopped.point)}); ${setup}`
				: setup;
			const running = start([
				"--import",
				`data:text/javascript,${encodeURIComponent(imported)}`,
				hobo,
				"cd",
				"rollback",
				"--camp",
				live,
				"--to",
				setId,
				"--yard",
				join(home, "release-yard.mjs"),
				"--reason",
				"Process stop trial",
				"--idempotency-key",
				key,
				"--cwd",
				home,
				"--json",
			]);
			if (stopped) {
				await running.until(stopped.hit);
				await running.kill();
			}
			const status = await running.closed;
			current.stop();
			return { status, output: running.output() };
		},
	};
}
