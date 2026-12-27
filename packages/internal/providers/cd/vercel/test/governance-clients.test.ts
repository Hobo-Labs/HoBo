import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { create } from "@bufbuild/protobuf";
import {
	canonicalManifestHash,
	parseManifest,
	serializeManifest,
} from "@hobo/bindles";
import {
	ArtifactKind,
	type BuildId,
	BuildManifestRecordSchema,
	CampConditionRecordSchema,
	CampConditionType,
	type CampId,
	CD_EVENTS,
	CD_STREAMS,
	ComplianceRecordSchema,
	ComplianceState,
	ConditionStatus,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SignalSource,
} from "@hobo/cd-core";
import { createSimulatedRealizer } from "@hobo/cd-core/compose";
import { statusEventsFor } from "@hobo/cd-core/reconcile";
import { recordJson } from "@hobo/cd-core/service";
import { openCdRuntime } from "@hobo/cli/cd-platform";
import type { EventInput } from "@hobo/core";
import { repoPath } from "@hobo/repo-root";
import { releaseOperator } from "@hobo/sdk";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";

const FLEET = "production";
const DECLARED = "deploy/prod";
const DRIFTED = ["web", "worker"];
const VIOLATED = ["bucket", "queue", "table"];
const STATE = {
	drift: DRIFTED.length,
	health: "unhealthy",
	violations: VIOLATED.length,
	approvals: 1,
} as const;
const QUESTIONS = [
	"drift",
	"health",
	"violations",
	"approvals",
	"budget",
] as const;
type Question = (typeof QUESTIONS)[number];
type Reading = { reads: string | number } | { refuses: string };
type Client = (camp: string, question: Question) => Promise<Reading>;

let home: string;
let topology: string;
const children: ReturnType<typeof spawn>[] = [];

async function seed() {
	const at = Date.now() - 13 * 3600000;
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: false,
		now: () => at,
		topologyFiles: [topology],
		realizers: { conductor: () => createSimulatedRealizer() },
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { cd, ctx, store, close } = opened.value;
	const campId = DECLARED as CampId;
	const observedAt = new Date(at).toISOString();
	async function append(stream: string, events: readonly EventInput[]) {
		let expectedSeq = 0;
		for await (const event of store.read(stream)) expectedSeq = event.seq;
		await store.append(stream, [...events], {
			expectedSeq,
			tenant: ctx.tenant,
			actor: ctx.principal,
		});
	}
	async function copyToFleet(streamOf: (id: string) => string, id: string) {
		const copy = id === DECLARED ? FLEET : `${id}-fleet`;
		const events: EventInput[] = [];
		for await (const { type, data } of store.read(streamOf(id)))
			events.push({
				type,
				data: JSON.parse(
					JSON.stringify(data).replaceAll(id, copy).replaceAll(DECLARED, FLEET),
				),
			});
		await append(streamOf(copy), events);
	}

	await append(
		CD_STREAMS.campStatus(campId),
		statusEventsFor(
			create(ReconcileObservationRecordSchema, {
				campId,
				setId: "set-1",
				reconcilerId: "conductor:seed",
				fenceToken: "1",
				status: ReconcileStatus.DRIFTED,
				observedAt,
				resources: DRIFTED.map((resource) => ({
					resource,
					kind: "service",
					driftKind: "changed:image",
				})),
			}),
			"seed",
		),
	);
	await append(CD_STREAMS.compliance(campId), [
		{
			type: CD_EVENTS.ComplianceObserved,
			data: recordJson(
				ComplianceRecordSchema,
				create(ComplianceRecordSchema, {
					campId,
					state: ComplianceState.NONCOMPLIANT,
					findings: VIOLATED.map((resource) => ({
						rule: "no-public-access",
						resource,
						state: ComplianceState.NONCOMPLIANT,
						severity: "high",
					})),
					evaluatedAt: observedAt,
				}),
			),
		},
	]);
	const observed = await cd.inventory.observe(
		{
			campId,
			source: SignalSource.HEALTH_SOURCE,
			claims: [],
			conditions: [
				create(CampConditionRecordSchema, {
					type: CampConditionType.READY,
					status: ConditionStatus.FALSE,
					reason: "probe-failed",
				}),
			],
		},
		ctx,
	);
	if (!observed.ok) throw new Error(JSON.stringify(observed.reasons));
	const declared = parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "application", version: "1" },
		resources: {
			application: { type: "data.v1", port: "hobo:hobo.application/v1" },
		},
	});
	const artifact = await cd.artifacts.put(
		Buffer.from(serializeManifest(declared)),
		{
			name: "bindle.declaration",
			kind: ArtifactKind.SOURCE_TREE,
			mediaType: "application/json",
		},
		ctx,
	);
	const build = await cd.ingest.manifest(
		{
			manifest: create(BuildManifestRecordSchema, {
				schemaVersion: "hobo.cd.build-manifest/v1",
				bindle: "sample",
				declarationHash: canonicalManifestHash(declared),
				artifacts: [artifact],
			}),
		},
		ctx,
	);
	if (!build.ok) throw new Error(JSON.stringify(build.reasons));
	const requested = await cd.promotions.promote(
		{
			buildId: build.value.buildId as BuildId,
			targets: [campId],
			idempotencyKey: "seed",
			proposal: true,
		},
		ctx,
	);
	if (!requested.ok) throw new Error(JSON.stringify(requested.reasons));
	for (let pass = 0; pass < 5; pass += 1) await cd.promotions.tick(ctx);
	for (const streamOf of [
		CD_STREAMS.campStatus,
		CD_STREAMS.compliance,
		CD_STREAMS.campInventory,
	])
		await copyToFleet(streamOf, DECLARED);
	await copyToFleet(CD_STREAMS.promotion, requested.value.promotionId);
	await close();
}

const HOBO = repoPath(import.meta.url, "apps/cli/dist/bin/hobo.js");
const HOBO_MCP = repoPath(import.meta.url, "apps/cli/dist/bin/hobo-mcp.js");
function environment() {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		HOBO_HOME: home,
		HOBO_CD_TOPOLOGY: topology,
	};
	if (!process.env.NODE_V8_COVERAGE)
		env.NODE_COMPILE_CACHE = join(home, "compile-cache");
	return env;
}

function start(...args: string[]) {
	const child = spawn(process.execPath, args, {
		cwd: home,
		env: environment(),
	});
	children.push(child);
	let log = "";
	child.stderr.on("data", (chunk) => {
		log += String(chunk);
	});
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	return {
		child,
		async line() {
			const { value, done } = await lines.next();
			if (done) throw new Error(`The process ended: ${log}`);
			return String(value);
		},
	};
}

const codeOf = z
	.object({ code: z.string() })
	.or(z.object({ reasons: z.tuple([z.object({ code: z.string() })]) }))
	.transform((body) => ("code" in body ? body.code : body.reasons[0].code));
const refusedBy = (text: string): Reading => ({
	refuses: codeOf.parse(JSON.parse(text)),
});

const answered = z.object({
	result: z.object({
		isError: z.boolean().optional(),
		content: z.tuple([z.object({ text: z.string() })]),
	}),
});
const page = z.object({
	rows: z.array(z.object({ state: z.string(), amount: z.number().optional() })),
	complete: z.literal(true),
});
function readMcp(question: Question, response: string): Reading {
	const { result } = answered.parse(JSON.parse(response));
	const [{ text }] = result.content;
	if (result.isError) return refusedBy(text);
	const { rows } = page.parse(JSON.parse(text));
	if (question === "approvals") return { reads: rows.length };
	const [row] = rows;
	if (!row) throw new Error("The page is empty");
	return { reads: question === "health" ? row.state : (row.amount ?? 0) };
}
const callOf = (question: Question) =>
	JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: `governance-${question}`, arguments: {} },
	});
const observer = (camp: string, ...flags: string[]) =>
	start(
		HOBO_MCP,
		"--monitor",
		home,
		"--camp",
		camp,
		"--govern",
		"Platform team",
		...flags,
	);

function mcpOverStdio(): Client {
	const servers = new Map<string, ReturnType<typeof start>>();
	return async (camp, question) => {
		const server = servers.get(camp) ?? observer(camp);
		servers.set(camp, server);
		server.child.stdin?.write(`${callOf(question)}\n`);
		return readMcp(question, await server.line());
	};
}

const listening = z.object({ url: z.string(), bearer: z.string() });
async function mcpOverHttp(camp: string) {
	const server = observer(camp, "--listen", "0");
	const { url, bearer } = listening.parse(JSON.parse(await server.line()));
	const read = (question: Question, token = bearer) =>
		fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: callOf(question),
		});
	return { read, stop: () => stop(server.child) };
}

const driftView = z.object({ resources: z.array(z.json()) });
const inventoryView = z.object({
	conditions: z.array(z.object({ type: z.string(), status: z.string() })),
});
const statusView = z.object({ drift: driftView, inventory: inventoryView });
const complianceView = z.object({
	compliance: z.array(
		z.object({
			state: z.string(),
			findings: z.array(z.object({ state: z.string() })),
		}),
	),
});
const promotionsView = z.object({
	promotions: z.array(z.object({ state: z.string() })),
});
const healthOf = (conditions: z.infer<typeof inventoryView>["conditions"]) =>
	conditions.some(
		({ type, status }) =>
			type !== "CAMP_CONDITION_TYPE_POSTURE_COMPLIANT" &&
			status === "CONDITION_STATUS_FALSE",
	)
		? "unhealthy"
		: "not unhealthy";
const violationsOf = (view: z.infer<typeof complianceView>) =>
	view.compliance
		.at(-1)
		?.findings.filter(({ state }) => state === "COMPLIANCE_STATE_NONCOMPLIANT")
		.length ?? 0;
const approvalsOf = ({ promotions }: z.infer<typeof promotionsView>) =>
	promotions.filter(
		({ state }) => state === "PROMOTION_STATE_AWAITING_APPROVAL",
	).length;

const apiOf =
	(origin: string): Client =>
	async (camp, question) => {
		const id = encodeURIComponent(camp);
		const paths = {
			drift: `camps/${id}/status`,
			health: `camps/${id}/status`,
			violations: `compliance?camp=${id}`,
			approvals: `promotions?camp=${id}`,
			budget: `budget?camp=${id}`,
		};
		const response = await fetch(`${origin}/v1/cd/${paths[question]}`);
		const text = await response.text();
		if (!response.ok) return refusedBy(text);
		const { value } = z.object({ value: z.json() }).parse(JSON.parse(text));
		if (question === "violations")
			return { reads: violationsOf(complianceView.parse(value)) };
		if (question === "approvals")
			return { reads: approvalsOf(promotionsView.parse(value)) };
		const { drift, inventory } = statusView.parse(value);
		return {
			reads:
				question === "drift"
					? drift.resources.length
					: healthOf(inventory.conditions),
		};
	};

const sdkOf =
	(origin: string): Client =>
	async (camp, question) => {
		const operator = releaseOperator({
			app: "sample",
			deadlineMs: Date.now() + 30000,
			signal: AbortSignal.timeout(30000),
			transport: (path, init) => fetch(origin + path, init),
		});
		const read = await operator.governance(camp);
		if (!read.ok) return { refuses: read.reason };
		const { drift, health, compliance, pendingApprovals, budget } = read.value;
		switch (question) {
			case "drift":
				return drift.state === "observed"
					? { reads: drift.resources.length }
					: { refuses: drift.state };
			case "health":
				return { reads: health.state };
			case "violations":
				return "findings" in compliance
					? {
							reads: compliance.findings.filter(
								({ state }) => state === "noncompliant",
							).length,
						}
					: { refuses: compliance.state };
			case "approvals":
				return { reads: pendingApprovals.promotions.length };
			case "budget":
				return { refuses: budget.state };
		}
	};

const cliCommand = (camp: string, question: Question) =>
	({
		drift: ["camp", "show", camp],
		health: ["camp", "show", camp],
		violations: ["compliance", "show", camp],
		approvals: ["status", "--camp", camp],
		budget: ["budget", "show", camp],
	})[question];
const runCli = (command: readonly string[]) =>
	new Promise<string>((resolve) =>
		children.push(
			execFile(
				process.execPath,
				[HOBO, "cd", ...command, "--format", "json"],
				{ cwd: home, env: environment() },
				(_error, stdout) => resolve(stdout),
			),
		),
	);
function cli(): Client {
	const outputs = new Map<string, Promise<string>>();
	const slots: Promise<string>[] = [];
	const outputOf = (camp: string, question: Question) => {
		const command = cliCommand(camp, question);
		const key = JSON.stringify(command);
		const saved = outputs.get(key);
		if (saved) return saved;
		const slot = outputs.size % 2;
		const output = Promise.resolve(slots[slot]).then(() => runCli(command));
		slots[slot] = output;
		outputs.set(key, output);
		return output;
	};
	for (const question of QUESTIONS) outputOf(FLEET, question);
	outputOf(DECLARED, "drift");
	return async (camp, question) =>
		readCli(question, await outputOf(camp, question));
}

function readCli(question: Question, text: string): Reading {
	const { ok, data } = z
		.object({ ok: z.boolean(), data: z.json() })
		.parse(JSON.parse(text));
	if (!ok) return refusedBy(text);
	if (question === "violations")
		return { reads: violationsOf(complianceView.parse(data)) };
	if (question === "approvals") {
		const [shown] = z
			.object({ camps: z.tuple([promotionsView]) })
			.parse(data).camps;
		return { reads: approvalsOf(shown) };
	}
	const { drift, status } = z
		.object({
			drift: driftView,
			status: inventoryView,
		})
		.parse(data);
	return {
		reads:
			question === "drift"
				? drift.resources.length
				: healthOf(status.conditions),
	};
}

const dashboardOf =
	(origin: string): Client =>
	async (camp, question) => {
		const query = new URLSearchParams({ camp, view: question });
		const response = await fetch(`${origin}/v1/cd/dashboard?${query}`);
		const text = await response.text();
		if (response.ok) return { reads: text };
		return text.includes("This dashboard does not show Camp governance state.")
			? { refuses: String(response.status) }
			: refusedBy(text);
	};

async function hostedMounts() {
	const server = start(
		`--import=${repoPath(import.meta.url, "scripts/lib/ts-loader.mts")}`,
		fileURLToPath(
			new URL("./support/governance-dashboard.ts", import.meta.url),
		),
		home,
	);
	const allowing = await server.line();
	const denying = await server.line();
	return { allowing, denying };
}

async function stop(child: ReturnType<typeof spawn>) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const ended = once(child, "close");
	child.kill("SIGKILL");
	await ended;
}

let origin: string;
beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "hobo-governance-clients-"));
	topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [
				{
					campId: DECLARED,
					yardId: "deploy",
					provider: "hobo-application",
					envType: "production",
				},
			],
		}),
	);
	await seed();
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const { port } = z.object({ port: z.number() }).parse(probe.address());
	probe.close();
	await once(probe, "close");
	start(HOBO, "serve", "cd", "--port", String(port));
	origin = `http://127.0.0.1:${port}`;
	await vi.waitFor(
		async () => expect((await fetch(`${origin}/healthz`)).ok).toBe(true),
		{ timeout: 30000, interval: 100 },
	);
}, 60000);
afterAll(async () => {
	await Promise.all(children.map(stop));
	await rm(home, { recursive: true, force: true });
});

it("gives every client the same governance state or an explicit refusal, as the MCP README says", async () => {
	const { allowing, denying } = await hostedMounts();
	const clients: readonly (readonly [string, Client])[] = [
		["MCP: `hobo-mcp --govern`", mcpOverStdio()],
		["API: `hobo serve cd`", apiOf(origin)],
		["API: hosted CD mount, default", apiOf(denying)],
		["SDK: `releaseOperator().governance()`", sdkOf(origin)],
		["CLI: `hobo cd`", cli()],
		["Dashboard, operator reads allowed", dashboardOf(allowing)],
		["Dashboard, default", dashboardOf(denying)],
	];
	const cell = (reading: Reading, question: Question) => {
		if ("refuses" in reading) return `refuses: \`${reading.refuses}\``;
		expect(question).not.toBe("budget");
		expect(reading.reads).toBe({ ...STATE, budget: undefined }[question]);
		return "yes";
	};
	const rows = await Promise.all(
		clients.map(async ([name, client]) => {
			const cells: string[] = [];
			for (const question of QUESTIONS)
				cells.push(cell(await client(FLEET, question), question));
			cells.push(cell(await client(DECLARED, "drift"), "drift"));
			return `| ${[name, ...cells].join(" | ")} |`;
		}),
	);
	expect(await sdkOf(denying)(FLEET, "drift")).toEqual({
		refuses: "INVALID_RESPONSE",
	});
	const table = [
		"| Client | Drift | Health | Violations | Approvals | Budget | Camp IDs with `/` |",
		"| --- | --- | --- | --- | --- | --- | --- |",
		...rows,
	].join("\n");
	expect(
		await readFile(repoPath(import.meta.url, "apps/mcp/README.md"), "utf8"),
	).toContain(table);
}, 60000);

it("reads the same state over MCP HTTP after a restart and refuses another bearer", async () => {
	const first = await mcpOverHttp(FLEET);
	const before = await (await first.read("drift")).text();
	expect(readMcp("drift", before)).toEqual({ reads: STATE.drift });
	const refused = await first.read("drift", "not-the-bearer");
	expect(refused.status).toBe(401);
	await first.stop();
	const next = await mcpOverHttp(FLEET);
	expect(readMcp("drift", await (await next.read("drift")).text())).toEqual({
		reads: STATE.drift,
	});
}, 60000);
