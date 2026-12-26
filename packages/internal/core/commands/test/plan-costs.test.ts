import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	createRegistryFromProviders,
} from "@hobo/control-plane";
import { cloneAsJson, type JsonValue } from "@hobo/core/json";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	billingSections,
	billingStatement,
	parseBillingRecord,
} from "@hobo/economics-pricing/billing-statement";
import {
	PLACEMENT_ASSUMPTIONS,
	placementSections,
} from "@hobo/economics-pricing/placement-statement";
import {
	billingAsOf,
	billingRecord,
	placementCostBook,
	placementGolden,
	placementInventory,
} from "@hobo/economics-pricing/placement-testing";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createHoboCli,
	createPlanCommand,
	createUpCommand,
	monthlyCostAfterCredit,
	type PlanCommandDeps,
} from "../src/index.js";

const web = {
	type: "component.v1",
	image: "oci://registry.example.com/golden-shop@sha256:abc123",
	runtime: "wasm",
	exports: ["wasi:http/incoming-handler"],
	bind: ["orders"],
};
const orders = { type: "data.v1", port: "kv" };

let root = "";
let project = "";
let stores: { close(): void }[] = [];

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), "hobo-plan-costs-"));
	project = path.join(root, placementInventory.workload);
	await mkdir(project);
	await write("hobo.bindle.json", {
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: { web, orders },
	});
});
afterEach(async () => {
	for (const store of stores) store.close();
	stores = [];
	await rm(root, { recursive: true, force: true });
});

async function write(file: string, value: JsonValue) {
	await writeFile(path.join(project, file), JSON.stringify(value));
}

function costBook(maxFirstMonthCost: string) {
	return write(
		"hobo.costs.json",
		cloneAsJson({
			...placementCostBook,
			quotes: { ...placementCostBook.quotes, maxFirstMonthCost },
		}),
	);
}

function cli(
	startDay: number = placementInventory.startDay,
	previewLocalUp?: PlanCommandDeps["previewLocalUp"],
) {
	const store = createRuntimeLocalEventStore({
		dataDir: path.join(root, `store-${stores.length}`),
		clock: createManualClock(),
	});
	stores.push(store);
	const runtime = {
		deployment: { kind: "cloud" as const },
		store,
		actorHost: createInMemoryActorHost(),
		executor: createInProcessExecutor({
			iac: {
				id: "mock",
				preview: async () => ({ summary: "preview", changes: 1 }),
				apply: async () => ({ endpoint: "mock.local" }),
				destroy: async () => {},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
		broker: createInProcessCredentialBroker(),
		registry: createRegistryFromProviders([createCloudflareProvider()]),
	};
	return createHoboCli({
		commands: {
			plan: createPlanCommand({
				runtime,
				...(previewLocalUp && { previewLocalUp }),
				now: () => startDay * 86_400_000,
			}),
			up: createUpCommand({ runtime }),
		},
	});
}

async function plan(startDay?: number) {
	const result = await cli(startDay).run(["plan", "--json"], { cwd: project });
	return { exitCode: result.exitCode, envelope: JSON.parse(result.stdout) };
}

describe("hobo plan hosting costs", () => {
	for (const {
		name,
		startDay,
		maxFirstMonthCost,
		statement,
	} of placementGolden)
		it(`matches the shared ${name} statement in JSON and text`, async () => {
			await costBook(maxFirstMonthCost);
			const { exitCode, envelope } = await plan(startDay);
			expect(exitCode).toBe(0);
			expect(envelope.ok).toBe(true);
			expect(envelope.data.costs).toEqual(statement);
			const { stdout } = await cli(startDay).run(["plan"], { cwd: project });
			for (const { title, lines } of placementSections(statement)) {
				expect(stdout).toContain(title);
				for (const { label, value } of lines)
					expect(stdout).toContain(`  ${label}: ${value}`);
			}
			for (const assumption of PLACEMENT_ASSUMPTIONS)
				expect(stdout).toContain(assumption);
		});

	it("names the selected option's monthly cost once credit ends", () => {
		expect(
			placementGolden.map(({ name, statement }) => [
				name,
				monthlyCostAfterCredit(statement),
			]),
		).toEqual([
			["credited", "USD 8.00"],
			["credit-expired", "USD 3.00"],
			["over-budget", undefined],
		]);
	});

	it("drops the earlier total when the Bindle gains a resource", async () => {
		await costBook("5");
		expect((await plan()).envelope.data.costs).toMatchObject({
			status: "priced",
		});
		await write("hobo.bindle.json", {
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: { web, orders, sessions: orders },
		});
		expect((await plan()).envelope.data.costs).toEqual({
			workload: "golden-shop",
			startDay: placementInventory.startDay,
			resources: ["web", "orders", "sessions"],
			status: "refused",
			reasons: ["missing-usage:sessions"],
		});
		const { stdout } = await cli().run(["plan"], { cwd: project });
		expect(stdout).toContain("Usage is not declared for sessions.");
		expect(stdout).not.toContain("USD");
		expect(stdout).not.toContain("This is an estimate");
	});

	it("prices any region when the region flag is empty", async () => {
		await costBook("5");
		const { stdout } = await cli().run(["plan", "--region", "", "--json"], {
			cwd: project,
		});
		expect(JSON.parse(stdout).data.costs).toMatchObject({ status: "priced" });
	});

	it("prices the region that the plan targets", async () => {
		await costBook("5");
		const { stdout } = await cli().run(["plan", "--region", "ENAM", "--json"], {
			cwd: project,
		});
		expect(JSON.parse(stdout).data.costs).toMatchObject({
			status: "refused",
			reasons: ["no-compatible-hosting"],
			options: [
				{ id: "current-host", reasons: ["region"] },
				{ id: "small-host", reasons: ["region"] },
			],
		});
	});

	it("prices the source Bindle that a local up would run", async () => {
		await costBook("5");
		await mkdir(path.join(project, "src"));
		await writeFile(
			path.join(project, "src/bindle.mjs"),
			`import { bindle } from ${JSON.stringify(import.meta.resolve("@hobo/bindles"))};
export default bindle("shop", (b) => ({ sessions: b.kv() }));
`,
		);
		const { stdout } = await cli(undefined, async () => ({
			ok: true,
			status: "ok",
			code: "HOBO_OK",
			message: "local preview",
			data: { command: "plan", resources: [{ name: "sessions" }] },
		})).run(["plan", "--json"], { cwd: project });
		const { data, message } = JSON.parse(stdout);
		expect(message).toMatch(/^local preview\n/);
		expect(data.resources).toEqual([{ name: "sessions" }]);
		expect(data.costs).toMatchObject({ resources: ["sessions"] });
		expect(data).not.toHaveProperty("planHash");
	});

	it("refuses with the reason a local up would give", async () => {
		const refusal = {
			ok: false,
			status: "no_bindle",
			code: "HOBO_UP_NO_BINDLE",
			message: "no source",
			data: { command: "plan" },
		};
		const { exitCode, stdout } = await cli(undefined, async () => refusal).run(
			["plan", "--json"],
			{ cwd: project },
		);
		expect(exitCode).toBe(1);
		expect(JSON.parse(stdout)).toMatchObject(refusal);
	});

	it("returns a local preview that lists no resources without loading a Bindle", async () => {
		await costBook("5");
		await writeFile(path.join(project, "app.js"), "document.title = 'x';");
		const preview = {
			ok: true,
			status: "ok",
			code: "HOBO_OK",
			message: "Would serve 2 files",
			data: { command: "plan" },
		};
		const { exitCode, stdout } = await cli(undefined, async () => preview).run(
			["plan", "--json"],
			{ cwd: project },
		);
		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout)).toMatchObject(preview);
	});

	it("plans the compiled file when up would not run on this computer", async () => {
		const { stdout } = await cli(undefined, async () => undefined).run(
			["plan", "--json"],
			{ cwd: project },
		);
		expect(JSON.parse(stdout).data.dependencyOrder).toEqual(["orders", "web"]);
	});

	it("leaves the plan unchanged without a cost book", async () => {
		const { exitCode, envelope } = await plan();
		expect(exitCode).toBe(0);
		expect(envelope.data).not.toHaveProperty("costs");
		expect(envelope.message).not.toContain("\n");
	});

	it("shows the same costs in an up preview", async () => {
		await costBook("5");
		const { stdout } = await cli().run(["up", "--what-if", "--json"], {
			cwd: project,
		});
		expect(JSON.parse(stdout).data.costs).toMatchObject({
			resources: ["web", "orders"],
		});
	});

	it.each([
		["not JSON", "{"],
		["a derived amount", '{"usage":[],"quotes":{"services":1}}'],
		["a missing price list", '{"usage":[]}'],
	])("rejects a cost book with %s", async (_name, text) => {
		await writeFile(path.join(project, "hobo.costs.json"), text);
		const { exitCode, envelope } = await plan();
		expect(exitCode).not.toBe(0);
		expect(envelope).toMatchObject({
			ok: false,
			code: "HOBO_PLAN_COSTS_INVALID",
		});
		expect(envelope.message).toContain("hobo.costs.json is not valid");
	});
});

describe("hobo plan bills", () => {
	const billedDay = Date.parse(billingAsOf) / 86_400_000;

	it("shows bills, unsettled items and one renewal warning in JSON and text", async () => {
		await write("hobo.billing.json", cloneAsJson(billingRecord));
		const { exitCode, envelope } = await plan(billedDay);
		const statement = billingStatement(
			parseBillingRecord(cloneAsJson(billingRecord)),
			{ asOf: new Date(billingAsOf).toISOString() },
		);
		expect(exitCode).toBe(0);
		expect(envelope.ok).toBe(true);
		expect(envelope.data.billing).toEqual(cloneAsJson(statement));
		const { stdout } = await cli(billedDay).run(["plan"], { cwd: project });
		for (const { title, lines } of billingSections(statement)) {
			expect(stdout).toContain(title);
			for (const { label, value } of lines)
				expect(stdout).toContain(`  ${label}: ${value}`);
		}
		expect(stdout.match(/Warning:/gu)).toHaveLength(1);
		expect(stdout).toContain(
			"hobo down removes every resource HoBo created, stored data included",
		);
	});

	it("accepts the quote it printed", async () => {
		await costBook("5");
		const { envelope } = await plan();
		const quote = envelope.data.quotes["current-host"];
		await write("hobo.billing.json", {
			quote,
			period: quote.window,
			charges: [],
		});
		expect((await plan()).envelope.data.billing).toMatchObject({
			unsettled: [{ reason: "period-open" }, { reason: "not-billed-yet" }],
			windows: [{ totals: [{ billed: null }] }],
		});
	});

	it("leaves the plan unchanged without a billing record", async () => {
		const { envelope } = await plan();
		expect(envelope.data).not.toHaveProperty("billing");
	});

	it.each([
		["not JSON", "{"],
		["no quote", '{"charges":[]}'],
		[
			"a charge that ends before it starts",
			JSON.stringify({
				...billingRecord,
				charges: billingRecord.charges.map((charge) => ({
					...charge,
					chargePeriodEnd: charge.chargePeriodStart,
				})),
			}),
		],
	])("refuses a billing record with %s", async (_name, text) => {
		await writeFile(path.join(project, "hobo.billing.json"), text);
		const { exitCode, envelope } = await plan(billedDay);
		expect(exitCode).not.toBe(0);
		expect(envelope).toMatchObject({
			ok: false,
			code: "HOBO_PLAN_BILLING_INVALID",
		});
		expect(envelope.message).toContain("hobo.billing.json is not valid");
	});
});
