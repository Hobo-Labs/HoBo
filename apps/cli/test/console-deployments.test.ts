import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@hobo/bindles";
import { createYardClient, type YardRuntime } from "@hobo/commands";
import { collectStream, parseRecoveryEvidence } from "@hobo/control-plane";
import type { JsonObject } from "@hobo/core";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, beforeEach, expect, it } from "vitest";
import { consoleDeployments } from "../src/console-deployments.js";
import { accountOf, ownsProject } from "../src/console-host.js";
import { createDefaultYardRuntime } from "../src/index.js";

const SIGN_IN = [
	{
		name: "work",
		kind: "oidc",
		issuer: "https://login.example",
		clientId: "console",
	},
	{
		name: "other",
		kind: "oidc",
		issuer: "https://other.example",
		clientId: "console",
	},
] as const;
const ADA = { tenant: "acme", principal: "login.example/ada" };
const evidence = [
	parseRecoveryEvidence({
		resourceId: "sessions",
		statement: "waiver:test data",
	}),
];

let directory: string;
let runtime: YardRuntime;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-console-deployments-"));
	runtime = {
		...createDefaultYardRuntime({ dataDir: directory }),
		hostingBudgetRequired: false,
	};
	const session = {
		issuer: SIGN_IN[0].issuer,
		tenant: ADA.tenant,
		principal: { kind: "user", id: "user:ada" } as const,
		token: "",
		issuedAt: new Date().toISOString(),
	};
	const up = await createYardClient(runtime).up(
		parseManifest({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: { sessions: { type: "data.v1", port: "kv" } },
		}),
		{ deploymentId: "shop", session },
	);
	expect(up.status).toBe("deployed");
});
afterEach(async () => {
	(runtime.store as RuntimeLocalEventStore).close();
	await rm(directory, { recursive: true, force: true });
});

const consoleOf = (known: YardRuntime | undefined, member = ADA) =>
	consoleDeployments({
		deployments: runtime.store,
		runtime: known,
		member,
		account: accountOf(SIGN_IN, member.principal),
		holds: (project) => ownsProject(runtime.store, SIGN_IN, member, project),
	});
const as = (member: typeof ADA) => consoleOf(runtime, member);

type Entry = readonly [type: string, data?: JsonObject];

async function teardownOf(
	project: string,
	entries: readonly Entry[],
	known?: YardRuntime,
) {
	const { tenant } = ADA;
	const identity = { issuer: SIGN_IN[0].issuer, tenant };
	await (runtime.store as RuntimeLocalEventStore).append(
		`deployment:${project}`,
		entries.map(([type, data]) => ({
			type,
			data: { deploymentId: project, tenant, identity, ...data },
		})),
		{ expectedSeq: 0, tenant, actor: { kind: "user", id: "user:ada" } },
	);
	return consoleOf(known).teardown(project, []);
}

it("tears a deployment down for its holder once its data is accounted for", async () => {
	const ada = as(ADA);
	expect(await ada.teardown("shop", [])).toMatchObject({
		status: "needs-human",
		destroyed: [],
		missingEvidence: ["sessions"],
	});
	expect(await ada.teardown("shop", evidence)).toMatchObject({
		status: "destroyed",
		destroyed: ["sessions"],
	});
	expect(await ada.inspect("shop")).toEqual({
		standing: "held",
		resources: [],
	});
});

it.each([
	[
		"the same name at another issuer",
		"acme",
		"other.example/ada",
		"other-holder",
	],
	["another person", "acme", "login.example/bo", "other-holder"],
	["another tenant", "globex", "login.example/ada", "none"],
])("does not let %s reach it", async (_who, tenant, principal, standing) => {
	const other = as({ tenant, principal });
	expect(await other.inspect("shop")).toEqual({ standing, resources: [] });
	expect(await other.teardown("shop", evidence)).toMatchObject({
		status: "needs-human",
		destroyed: [],
	});
	expect((await as(ADA).inspect("shop")).resources).toHaveLength(1);
});

it("counts a deployment as gone without a runtime only after its own teardown", async () => {
	const ada = consoleOf(undefined);
	expect(await ada.teardown("shop", evidence)).toMatchObject({
		status: "needs-human",
		reason: expect.stringContaining("hobo down"),
	});
	await as(ADA).teardown("shop", evidence);
	expect(await ada.teardown("shop", evidence)).toEqual({
		status: "destroyed",
		destroyed: [],
	});
});

it.each([
	["a plan", []],
	["a rollback", ["deployment.RolledBack"]],
])(
	"never reports budgeted hosting as deleted after %s",
	async (_what, more) => {
		const entries: Entry[] = [
			["deployment.Requested", { config: { budgetId: "team" } }],
			["hosting.BudgetReserved"],
			["deployment.Planned"],
			...more.map((type): Entry => [type]),
		];
		for (const [project, known] of [
			["unreachable", undefined],
			["reachable", runtime],
		] as const)
			expect(await teardownOf(project, entries, known)).toMatchObject({
				status: "needs-human",
				destroyed: [],
				reason: expect.stringContaining("budgeted hosting"),
			});
	},
);

it.each([
	["a plan that has not started a resource", ["Planned"], "needs-human"],
	["a restarted deployment", ["RolledBack", "Reopened"], "needs-human"],
	["a delivery after a teardown", ["RolledBack", "Claimed"], "needs-human"],
	["a CD delivery after a teardown", ["RolledBack", "Held"], "needs-human"],
	["an unanswered request", ["RolledBack", "Requested"], "needs-human"],
	["a rejection beside a plan", ["Planned", "PlanRejected"], "needs-human"],
	["a finished teardown", ["Planned", "RolledBack"], "destroyed"],
	["a rejected plan", ["PlanRejected"], "destroyed"],
])("reads %s from the journal", async (_what, types, status) => {
	const entries = ["Requested", ...types].map(
		(type): Entry => [`deployment.${type}`, { config: {} }],
	);
	expect(await teardownOf("journal", entries)).toMatchObject({ status });
});

it.each([
	["first", ["Held"]],
	["claimed", ["Claimed"]],
	["repeated", ["Requested", "Planned", "RolledBack", "Held"]],
	["beside cloud resources", ["Requested", "Planned", "Held"]],
])(
	"does not report a %s CD delivery as deleted when it only reaches the cloud",
	async (_what, types) => {
		const entries = types.map(
			(type): Entry => [
				`deployment.${type}`,
				type === "Claimed"
					? { accepted: true, newOwner: { kind: "user", id: "user:ada" } }
					: { config: {} },
			],
		);
		expect(await teardownOf("journal", entries, runtime)).toMatchObject({
			status: "needs-human",
			destroyed: [],
			reason: expect.stringContaining("HoBo CD"),
		});
		const events = await collectStream(runtime.store, "deployment:journal");
		expect(events).toHaveLength(entries.length);
	},
);

it("runs the teardown again so that an interrupted one releases what it held", async () => {
	const releases: string[] = [];
	const quota: YardRuntime = {
		...runtime,
		tenantQuota: {
			claim: async () => ({}),
			async release({ claimKey }) {
				releases.push(claimKey);
				return { kind: "released" };
			},
		},
	};
	const ada = consoleOf(quota);
	await ada.teardown("shop", evidence);
	expect(await ada.teardown("shop", [])).toMatchObject({
		status: "destroyed",
		destroyed: [],
	});
	expect(releases).toEqual([expect.any(String), releases[0]]);
});

it("acts under the account ID that hobo login records", async () => {
	const before = await collectStream(runtime.store, "deployment:shop");
	await as(ADA).teardown("shop", evidence);
	const events = await collectStream(runtime.store, "deployment:shop");
	const actors = events.slice(before.length).map(({ actor }) => actor.id);
	expect(new Set(actors)).toEqual(new Set(["user:ada"]));
});
