import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { createVirtualClock } from "../../../../../../test/setup/load/clock.js";
import { loadStages } from "../../../../../../test/setup/load/stages.js";
import {
	simulateWebhookLoad,
	type WebhookReport,
} from "../bench/webhook-load/simulation.js";
import type { InstallationName } from "../bench/webhook-load/workload.js";
import { relayInstallAssets } from "../src/assets.js";
import { githubCiProviders } from "../src/provider-contracts.js";
import { createRelayHost } from "../src/relay-host.js";
import { signWebhookBody } from "../src/webhook-signature.js";
import { config, SECRET } from "./fixtures.js";

const directory = mkdtempSync(join(tmpdir(), "hobo-webhook-load-"));
const plan = {
	seed: 1162,
	peakPerSecond: 1,
	matrixPerSecond: 40,
	tickMs: 5_000,
	batch: 10,
	faults: true,
	stages: loadStages({ peak: 20, burst: 20, soak: 200, recovery: 20 }),
};
let report: WebhookReport;

beforeAll(async () => {
	report = await simulateWebhookLoad(
		plan,
		createVirtualClock(),
		join(directory, "load.sqlite"),
	);
}, 60_000);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function installation(name: InstallationName) {
	const summary = report.outcome.installations[name];
	if (!summary) throw new Error(`no deliveries for ${name}`);
	return summary;
}

it("refuses deliveries over the limit before any processing", () => {
	const { outcome } = report;
	const busy = installation("busy");
	expect(busy.limited).toBeGreaterThan(0);
	expect(outcome.stages[1]?.accepted).toBeGreaterThan(0);
	expect(outcome.processedAfterRefusal).toBe(0);
	expect(outcome.providerRequests).toBe(0);
	expect(busy.processed).toBe(busy.accepted);
});

it("processes every accepted delivery once, through a provider pause and a store outage", () => {
	const { outcome } = report;
	expect(outcome.processorFailures).toBeGreaterThan(0);
	expect(
		outcome.stages.reduce((sum, { unavailable }) => sum + unavailable, 0),
	).toBeGreaterThan(0);
	expect(
		outcome.stages.reduce((sum, { duplicate }) => sum + duplicate, 0),
	).toBeGreaterThan(0);
	expect(outcome.unprocessed).toBe(0);
	expect(outcome.processedTwice).toBe(0);
	for (const stage of outcome.stages)
		expect(stage.processed).toBe(stage.accepted);
});

it("keeps other installations on time while one floods the inbox", () => {
	for (const name of ["steady", "quiet"] as const)
		expect(installation(name).limited).toBe(0);
	const age = (name: InstallationName) =>
		installation(name).inboxAgeMs.p95 ?? Number.POSITIVE_INFINITY;
	expect(age("busy")).toBeGreaterThan(60_000);
	expect(age("quiet")).toBeLessThan(4 * plan.tickMs);
	expect(age("steady")).toBeLessThan(4 * plan.tickMs);
});

it("accepts and processes deliveries while the agent is stuck", async () => {
	const store = new SqliteCiStore(join(directory, "agent.sqlite"), {
		providers: githubCiProviders,
	});
	await store.configure(config(), 0, new Date().toISOString());
	let release = () => {};
	const stuck = new Promise<void>((resolve) => {
		release = resolve;
	});
	let passes = 0;
	const acknowledged = vi.spyOn(store, "ackWebhook");
	const unavailable = async () => new Response(null, { status: 503 });
	const { service } = createRelayHost({
		store,
		github: { appRequest: unavailable, request: unavailable },
		identity: {
			async verify() {
				throw new Error("unexpected runner identity request");
			},
		},
		webhookSecret: SECRET,
		authenticate: () => undefined,
		publicOrigin: "https://relay.example",
		assets: relayInstallAssets(),
		port: 0,
		tickIntervalMs: 10,
		agent: {
			intervalMs: 10,
			async tick() {
				passes++;
				await stuck;
			},
		},
	});
	await service.start();
	try {
		const { port } = z
			.object({ port: z.number() })
			.parse(service.server.address());
		await vi.waitFor(() => expect(passes).toBe(1));
		for (let id = 1; id <= 20; id++) {
			const body = JSON.stringify({
				action: "completed",
				installation: { id: 10 },
				repository: { id: 101, full_name: "Org/Repo" },
				workflow_run: { id, run_attempt: 1, head_sha: "a".repeat(40) },
			});
			const response = await fetch(
				`http://127.0.0.1:${port}/ci/github/webhooks`,
				{
					method: "POST",
					headers: {
						"x-github-event": "workflow_run",
						"x-github-delivery": `stuck-agent-${id}`,
						"x-hub-signature-256": signWebhookBody(SECRET, Buffer.from(body)),
					},
					body,
				},
			);
			expect(response.status).toBe(202);
		}
		await vi.waitFor(() => expect(acknowledged).toHaveBeenCalledTimes(20), {
			timeout: 5_000,
		});
		expect(passes).toBe(1);
	} finally {
		release();
		await service.stop();
	}
}, 15_000);
