import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHoboCli } from "@hobo/commands";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	createPostgresTenantBilling,
	type TenantBilling,
} from "@hobo/economics-billing";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Pool } from "pg";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createBrokerCommand } from "../src/broker-command.js";
import type { ReleaseStore } from "../src/release-operations.js";
import { releaseStore } from "./helpers/release-store.js";

afterEach(() => vi.unstubAllEnvs());

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const pending = { state: "pending", needs: "the owner's decision" };
const missing = { state: "missing", needs: "a run on the hosted path" };
const record = (version: number, change: JsonObject = {}): JsonObject => ({
	schema: "hobo.deployment-release/v1",
	application: "sample",
	version,
	switch: "off",
	images: ["registry.test/sample"],
	decision: pending,
	legal: pending,
	support: { state: "unavailable", needs: "a staffed rota" },
	stage: { name: "closed", needs: "a first cohort" },
	evidence: {
		firstUse: missing,
		offline: missing,
		costs: missing,
		backup: missing,
		recovery: missing,
		cleanup: missing,
	},
	...change,
});
const stop = {
	action: "stop",
	application: "sample",
	cause: "cross-owner-exposure",
	reportedBy: "fixture operator",
	detail: "fixture incident",
};

const billing: TenantBilling = {
	...createPostgresTenantBilling({ pool: new Pool() }),
	initialize: async () => {},
	expectProviderCosts: async () => ({
		currency: "USD",
		estimated: [{ resource: "vercel", minorUnits: 100 }],
		uncosted: [],
	}),
};

function broker(releases: ReleaseStore, ownerAbsent = false) {
	const command = createBrokerCommand({
		catalog: { catalogHash: "sha256:none", definitions: () => [] },
		releases,
		ownerAbsent,
		openBilling: async () => ({
			billing,
			provider: async () => {
				throw new Error("reconcile never charges");
			},
			close: async () => {},
		}),
	});
	const cli = createHoboCli({ commands: { broker: command } });
	return async (subcommand: "release" | "billing", request: JsonObject) => {
		const dir = await mkdtemp(join(tmpdir(), "hobo-release-cli-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const file = join(dir, "request.json");
		await writeFile(file, JSON.stringify(request));
		const { stdout } = await cli.run(
			["broker", subcommand, "--request", file, "--json"],
			{ cwd: dir },
		);
		return z.json().parse(JSON.parse(stdout));
	};
}

const Released = z.object({
	data: z.object({
		releases: z.tuple([
			z.object({
				verdict: z.object({
					refusals: z.array(z.object({ code: z.string() })),
				}),
			}),
		]),
	}),
});
const codes = (output: JsonValue) =>
	Released.parse(output).data.releases[0].verdict.refusals.map(
		({ code }) => code,
	);

it("lets the owner publish and an agent only stop or read", async () => {
	const store = releaseStore();
	const owner = broker(store);
	const agent = broker(store, true);
	const publish = { action: "publish", record: record(1) };

	expect(await agent("release", publish)).toMatchObject({
		ok: false,
		code: "HOBO_RELEASE_OWNER_REQUIRED",
	});
	vi.stubEnv("HOBO_AGENT_ID", "agent:fixture");
	expect(await owner("release", publish)).toMatchObject({
		ok: false,
		code: "HOBO_RELEASE_OWNER_REQUIRED",
	});
	vi.unstubAllEnvs();

	expect(codes(await owner("release", publish))).toContain("switched-off");
	expect(await owner("release", publish)).toMatchObject({
		ok: false,
		code: "HOBO_RELEASE_SUPERSEDED",
	});
	expect(
		await agent("release", { ...stop, application: "smaple" }),
	).toMatchObject({ ok: false, code: "HOBO_RELEASE_UNKNOWN" });
	expect(codes(await agent("release", stop))).toContain("stopped");
	expect(codes(await agent("release", { action: "status" }))).toContain(
		"stopped",
	);
});

it.each([
	{ action: "publish", record: record(1, { switch: "maybe" }) },
	{ ...stop, reportedBy: "" },
	{ ...stop, application: "Not An Application" },
])("refuses a malformed $action", async (request) => {
	expect(await broker(releaseStore())("release", request)).toMatchObject({
		ok: false,
		code: "HOBO_RELEASE_INVALID",
	});
});

it.each([
	{ name: "an excess", charge: { minorUnits: 101, currency: "USD" } },
	{ name: "a foreign", charge: { minorUnits: 1, currency: "EUR" } },
	{
		name: "an unplanned",
		charge: { resource: "other\nregion", minorUnits: 1, currency: "USD" },
	},
])(
	"stops new deployments on $name charge, before the month ends",
	async ({ charge }) => {
		const run = broker(releaseStore());
		await run("release", {
			action: "publish",
			record: record(1, { switch: "on" }),
		});
		const reconcile = (line: JsonObject) =>
			run("billing", {
				action: "reconcile",
				periodId: "2026-10",
				observedThrough: "2026-10-02T00:00:00Z",
				costBook: { currency: "USD", rates: [] },
				charges: [{ resource: "vercel", ...line }],
			});
		expect(await reconcile({ minorUnits: 100, currency: "USD" })).toMatchObject(
			{ data: { result: { stoppedReleases: [] } } },
		);
		expect(await reconcile(charge)).toMatchObject({
			data: { result: { stoppedReleases: ["sample"] } },
		});
		expect(codes(await run("release", { action: "status" }))).toContain(
			"stopped",
		);
		expect(await reconcile(charge)).toMatchObject({
			data: { result: { stoppedReleases: [] } },
		});
	},
);

it("shows an agent on MCP the record the owner published, and keeps its stop", async () => {
	const home = await mkdtemp(join(tmpdir(), "hobo-release-mcp-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		HOBO_HOME: join(home, ".hobo"),
	};
	let sequence = 0;
	const files = async (request: JsonObject) => {
		const file = join(home, `request-${++sequence}.json`);
		await writeFile(file, JSON.stringify(request));
		return ["release", "--request", file, "--json"];
	};
	const owner = async (request: JsonObject) => {
		const { stdout } = await promisify(execFile)(
			process.execPath,
			["dist/bin/hobo.js", "broker", ...(await files(request))],
			{ cwd: packageDir, env },
		);
		return stdout;
	};
	const first = await Promise.all([
		owner({ action: "status" }),
		owner({ action: "status" }),
	]);
	for (const output of first)
		expect(z.json().parse(JSON.parse(output))).toMatchObject({
			ok: true,
			status: "status",
			data: { releases: [] },
		});
	await owner({ action: "publish", record: record(1, { switch: "on" }) });
	const agent = new Client({ name: "test", version: "0" });
	await agent.connect(
		new StdioClientTransport({
			command: process.execPath,
			args: ["dist/bin/hobo-mcp.js"],
			cwd: packageDir,
			env,
			stderr: "ignore",
		}),
	);
	onTestFinished(() => agent.close());
	const call = async (request: JsonObject) =>
		JSON.stringify(
			await agent.callTool({
				name: "broker",
				arguments: { cwd: home, args: await files(request) },
			}),
		);
	expect(await call({ action: "status" })).toContain("legal-pending");
	expect(await call({ action: "publish", record: record(2) })).toContain(
		"HOBO_RELEASE_OWNER_REQUIRED",
	);
	await call(stop);
	expect(await owner({ action: "status" })).toContain(
		"New deployments are stopped",
	);
}, 60_000);
