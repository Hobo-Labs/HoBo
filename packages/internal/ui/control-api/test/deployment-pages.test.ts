import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CLOUD_EVENTS,
	computeDrift,
	type DeploymentPlan,
	deploymentDeployed,
	deploymentImported,
	deploymentPlanned,
	deploymentPlanRejected,
	deploymentRequested,
	deploymentRolledBack,
	deploymentStreamId,
	deploymentViewProjection,
	desiredSpecHash,
	resourceFailed,
	resourceProvisioned,
	resourceProvisioning,
	resourceReconciled,
	topologyViewProjection,
} from "@hobo/control-plane";
import { openOrganizations } from "@hobo/control-plane/organizations";
import type { EventInput } from "@hobo/core";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { deploymentPages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const LIST = "/console/deployments";
const ADA = { tenant: "acme", principal: "idp.example/ada" };
const START = Date.parse("2026-12-26T07:00:00.000Z");
const MINUTE = 60_000;

const PLAN: DeploymentPlan = {
	schema: "hobo.deployment-plan/v1",
	objective: "min-cost",
	dependencyOrder: ["db", "web"],
	resources: [
		{
			name: "db",
			port: "data.sql",
			provider: "postgres-yard",
			region: "eu-west-1",
			deps: [],
		},
		{ name: "web", port: "compute", provider: "local-yard", deps: ["db"] },
	],
};

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;
let now: number;
let unreadable: Error[];
let holder: string;

const open = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => true,
	});

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	now = START;
	unreadable = [];
	holder = ADA.principal;
	directory = await mkdtemp(join(tmpdir(), "hobo-deployments-"));
	store = createRuntimeLocalEventStore({
		dataDir: join(directory, "store"),
		clock: { now: () => new Date(now).toISOString() },
	});
	world = await openConsoleWorld(
		deploymentPages({
			open,
			async *history(project, { members }) {
				if (members.some(({ principal }) => principal === holder))
					yield* store.read(deploymentStreamId(project));
			},
			report: (error) => unreadable.push(error),
			now: () => now,
		}),
		{ ada: ["acme"], bo: ["acme"], cy: ["globex"] },
	);
});
afterEach(async () => {
	await world.close();
	store.close();
	await rm(directory, { recursive: true, force: true });
});

const requested = (deploymentId: string) =>
	deploymentRequested({
		deploymentId,
		bindleHash: "sha256:b1",
		objective: "min-cost",
	});
const planned = (deploymentId: string, plan = PLAN) =>
	deploymentPlanned({ deploymentId, planHash: "sha256:p1", plan });
const hashOf = (resourceId: string, { resources }: DeploymentPlan) => {
	const resource = resources.find(({ name }) => name === resourceId);
	if (resource === undefined) throw new Error("not planned");
	return desiredSpecHash(resource);
};
const provisioning = (deploymentId: string, resourceId: string, plan = PLAN) =>
	resourceProvisioning({
		deploymentId,
		resourceId,
		execId: resourceId,
		programHash: "sha256:program",
		specHash: hashOf(resourceId, plan),
	});
const provisioned = (deploymentId: string, resourceId: string, plan = PLAN) =>
	resourceProvisioned({
		deploymentId,
		resourceId,
		outputs: {},
		execId: resourceId,
		specHash: hashOf(resourceId, plan),
	});
const destroyed = (deploymentId: string, resourceId: string): EventInput => ({
	type: CLOUD_EVENTS.ResourceDestroyed,
	data: { deploymentId, resourceId },
});
const failed = (deploymentId: string, resourceId: string) =>
	resourceFailed({
		deploymentId,
		resourceId,
		reason: "quota reached",
		classification: "fatal",
		crossedNoGoThreshold: true,
	});
const only = (...names: string[]): DeploymentPlan => ({
	...PLAN,
	dependencyOrder: names,
	resources: PLAN.resources
		.filter(({ name }) => names.includes(name))
		.map((resource) => ({
			...resource,
			deps: resource.deps.filter((dep) => names.includes(dep)),
		})),
});
const MOVED: DeploymentPlan = {
	...PLAN,
	resources: PLAN.resources.map(({ name, port }) => ({
		name,
		port,
		provider: "new-yard",
		deps: [],
	})),
};
const deployedShop = (id: string) => [
	requested(id),
	planned(id),
	provisioning(id, "db"),
	provisioned(id, "db"),
	provisioning(id, "web"),
	provisioned(id, "web"),
	deploymentDeployed({ deploymentId: id, planHash: "sha256:p1" }),
];

const record = (
	project: string,
	events: EventInput[],
	{ tenant = "acme", expectedSeq = 0 } = {},
) =>
	store.append(deploymentStreamId(project), events, {
		expectedSeq,
		tenant,
		actor: { kind: "user", id: "ada" },
	});

async function assign(member: ConsoleSession, ...projects: string[]) {
	const { id } = await open(member).create(`Team ${member.tenant}`);
	const { workspaces } = await open(member).createWorkspace(id, "Production");
	for (const project of projects)
		await open(member).assignProject(id, workspaces[0]?.id ?? "", project);
	return id;
}

async function recorded(project: string) {
	const events = [];
	for await (const event of store.read(deploymentStreamId(project)))
		events.push(event);
	return events;
}

async function projected(project: string) {
	const events = await recorded(project);
	const view = deploymentViewProjection.get(
		deploymentViewProjection.fold(events),
		project,
	);
	const topology = topologyViewProjection.get(
		topologyViewProjection.fold(events),
		project,
	);
	if (view === undefined || topology === undefined)
		throw new Error("nothing projected");
	return { view, topology, drift: computeDrift(view) };
}

const words = (page: string) =>
	page
		.replace(/<style>.*?<\/style>/su, "")
		.replaceAll(/<[^>]+>/gu, " ")
		.replaceAll(/\s+/gu, " ");

it("shows people only deployments of their own account and organizations", async () => {
	await record("shop", deployedShop("shop"));
	await record("theirs", deployedShop("theirs"), { tenant: "globex" });
	await assign(ADA, "shop", "theirs");
	const [ada, bo, cy] = [
		await world.signIn("ada"),
		await world.signIn("bo"),
		await world.signIn("cy"),
	];
	const own = words(await (await ada.get(LIST)).text());
	expect(own).toContain("shop Deployed");
	expect(own).toContain("theirs Missing · no deployment recorded");
	const foreign = await (await ada.get(`${LIST}/theirs`)).text();
	expect(foreign).toContain("no deployment is recorded");
	expect(foreign).not.toContain("postgres-yard");
	for (const other of [bo, cy]) {
		expect(await (await other.get(LIST)).text()).toContain(
			"No projects to show",
		);
		const refused = await other.get(`${LIST}/shop`);
		expect(refused.status).toBe(404);
		expect(await refused.text()).not.toContain("postgres-yard");
	}
	const signedOut = await world.visit(`${LIST}/shop`);
	expect(signedOut.headers.get("location")).toBe("/console/sign-in");
});

it("hides a deployment from an organization that may no longer read it", async () => {
	await record("shop", deployedShop("shop"));
	await assign(ADA, "shop");
	const ada = await world.signIn("ada");
	expect(await (await ada.get(`${LIST}/shop`)).text()).toContain(
		"postgres-yard",
	);
	holder = "someone.example/else";
	const page = await (await ada.get(`${LIST}/shop`)).text();
	expect(page).toContain(
		"no deployment is recorded for this project in this organization",
	);
	expect(page).not.toContain("postgres-yard");
	expect(words(await (await ada.get(LIST)).text())).toContain(
		"shop Missing · no deployment recorded for this organization",
	);
});

it("shows the values of the source projections", async () => {
	await record("shop", deployedShop("shop"));
	await assign(ADA, "shop");
	const { view, topology, drift } = await projected("shop");
	expect([view.status, drift.status]).toEqual(["deployed", "in-sync"]);
	const page = await (
		await (await world.signIn("ada")).get(`${LIST}/shop`)
	).text();
	const text = words(page);
	expect(text).toContain("Status Deployed");
	expect(text).toContain(`Provisioned resources ${drift.summary.realized}`);
	expect(text).toContain("Plan check Matches");
	for (const node of topology.nodes.filter(({ kind }) => kind === "resource"))
		expect(text).toContain(
			`${node.label} ${node.providerId === "postgres-yard" ? "Uses no other resource" : "Uses: db"} Provider Region Port ${node.providerId} ${node.region ?? "Not recorded"} ${node.port} Provisioned · recorded 26 Dec 2026, 07:00 UTC`,
		);
	expect(topology.edges.filter(({ kind }) => kind === "binding")).toEqual([
		{ from: "resource:web", to: "resource:db", kind: "binding" },
	]);
	expect(page).toContain('Uses: <a href="#stage-0">db</a>');
});

it("marks missing and stale evidence", async () => {
	await record("stuck", [
		requested("stuck"),
		planned("stuck"),
		provisioning("stuck", "db"),
	]);
	await assign(ADA, "stuck", "never");
	const ada = await world.signIn("ada");
	const read = async (path: string) =>
		words(await (await ada.get(path)).text());
	now = START + 30 * MINUTE;
	expect(await read(`${LIST}/stuck`)).not.toContain("Stale");
	expect(await read(`${LIST}/stuck`)).toContain(
		"Missing: nothing is recorded about what happened to this resource",
	);
	now += 1;
	expect(await read(LIST)).toContain("07:00 UTC · Stale");
	const stuck = await read(`${LIST}/stuck`);
	expect(stuck).toContain("Stale: this deployment had unfinished work");
	expect(stuck).toContain(
		"Provisioning · recorded 26 Dec 2026, 07:00 UTC Stale: nothing newer is recorded",
	);
	expect(await read(`${LIST}/never`)).toContain(
		"Missing: no deployment is recorded",
	);
	await record(
		"stuck",
		[
			provisioned("stuck", "db"),
			provisioning("stuck", "web"),
			provisioned("stuck", "web"),
			deploymentDeployed({ deploymentId: "stuck", planHash: "sha256:p1" }),
		],
		{ expectedSeq: 3 },
	);
	now += 24 * 60 * MINUTE;
	expect(await read(`${LIST}/stuck`)).not.toContain("Stale");
});

it("keeps a planned move apart from what is provisioned", async () => {
	await record("moved", [...deployedShop("moved"), planned("moved", MOVED)]);
	await assign(ADA, "moved");
	const ada = await world.signIn("ada");
	const read = async () => words(await (await ada.get(`${LIST}/moved`)).text());
	const before = await read();
	expect(before).toContain(
		"postgres-yard eu-west-1 data.sql new-yard (planned) Not recorded data.sql Provisioned",
	);
	expect(before).not.toContain("Uses: db");
	expect(before).toContain("Plan check Changes pending");
	expect(before).toContain("db is provisioned, but the newest plan changes it");
	expect(before).not.toContain("is already provisioned");
	now += 31 * MINUTE;
	expect(await read()).toContain("Stale: this deployment had unfinished work");
	await record(
		"moved",
		[
			destroyed("moved", "db"),
			provisioning("moved", "db", MOVED),
			provisioned("moved", "db", MOVED),
		],
		{ expectedSeq: 8 },
	);
	const after = await read();
	expect(after).toContain("Port new-yard Not recorded data.sql Provisioned");
	expect(after).not.toContain("postgres-yard");
});

it("credits a result to the plan its operation started from", async () => {
	await record("late", [
		requested("late"),
		planned("late"),
		provisioning("late", "db"),
		planned("late", MOVED),
		provisioned("late", "db"),
	]);
	await assign(ADA, "late");
	expect(
		words(await (await (await world.signIn("ada")).get(`${LIST}/late`)).text()),
	).toContain(
		"postgres-yard eu-west-1 data.sql new-yard (planned) Not recorded data.sql Provisioned",
	);
});

it("does not call finished work stale or removed work deployed", async () => {
	await record("same", [
		...deployedShop("same"),
		requested("same"),
		planned("same"),
	]);
	await record("failed", [
		...deployedShop("failed"),
		planned("failed", MOVED),
		failed("failed", "web"),
	]);
	await record("gone", [
		...deployedShop("gone"),
		destroyed("gone", "web"),
		destroyed("gone", "db"),
	]);
	await record("undone", [
		...deployedShop("undone"),
		deploymentRolledBack({
			deploymentId: "undone",
			targetSetId: "attempt-1",
			reason: "stopped by the operator",
		}),
	]);
	await record("trimmed", [
		...deployedShop("trimmed"),
		planned("trimmed", only("db")),
	]);
	await assign(ADA, "same", "failed", "gone", "undone", "trimmed");
	now += 24 * 60 * MINUTE;
	const ada = await world.signIn("ada");
	const read = async (path: string) =>
		words(await (await ada.get(path)).text());
	const list = await read(LIST);
	expect(list).not.toContain("Stale");
	expect(list).toContain("same Planned");
	expect(list).toContain("07:00 UTC · Failed: web");
	expect(list).toContain("gone Removed");
	expect(await read(`${LIST}/same`)).toContain("is already provisioned");
	expect(await read(`${LIST}/failed`)).toContain("web failed quota reached");
	const gone = await read(`${LIST}/gone`);
	expect(gone).toContain("No current placement. Destroyed");
	expect(gone).not.toContain("postgres-yard");
	const undone = await read(`${LIST}/undone`);
	expect(undone).toContain("Rolled back stopped by the operator");
	expect(undone).not.toContain("attempt-1");
});

it("follows the newest plan after a failure, a removal or a dropped resource", async () => {
	await record("retry", [
		requested("retry"),
		planned("retry"),
		provisioning("retry", "db"),
		failed("retry", "db"),
		planned("retry"),
	]);
	await record("again", [
		...deployedShop("again"),
		destroyed("again", "db"),
		planned("again"),
	]);
	await record("dropped", [
		requested("dropped"),
		planned("dropped"),
		provisioning("dropped", "db"),
		provisioned("dropped", "db"),
		planned("dropped", only("db")),
	]);
	await assign(ADA, "retry", "again", "dropped");
	now += 31 * MINUTE;
	const ada = await world.signIn("ada");
	const read = async (path: string) =>
		words(await (await ada.get(path)).text());
	expect(await read(LIST)).toContain("07:00 UTC · Failed: db · Stale");
	expect(await read(`${LIST}/again`)).toContain(
		"Port postgres-yard (planned) eu-west-1 data.sql Destroyed",
	);
	const dropped = await read(`${LIST}/dropped`);
	expect(dropped).toContain("postgres-yard eu-west-1 data.sql Provisioned");
	expect(dropped).not.toContain("web");
	expect(dropped).not.toContain("Missing");
});

it("does not call unverified or interrupted work finished", async () => {
	await record("adopted", [
		deploymentImported({
			deploymentId: "adopted",
			bindleHash: "sha256:b1",
			resources: ["db"],
		}),
		planned("adopted", only("db")),
	]);
	await record("crashed", deployedShop("crashed").slice(0, -1));
	await record("resolved", [
		requested("resolved"),
		planned("resolved"),
		provisioning("resolved", "db"),
		resourceFailed({
			deploymentId: "resolved",
			resourceId: "db",
			reason: "timed out",
			classification: "fatal",
			crossedNoGoThreshold: false,
			requiresReconciliation: true,
			reconciliationOperation: "apply",
		}),
	]);
	const uncertain = (await recorded("resolved")).at(-1);
	await record(
		"resolved",
		[
			resourceReconciled({
				deploymentId: "resolved",
				resourceId: "db",
				failureEventId: uncertain?.id ?? "",
				operation: "apply",
				outcome: "applied",
				evidenceRef: "evidence:1",
				financialEvidenceRef: "evidence:2",
				financialDisposition: "none",
				claimDigest: "sha256:claim",
				specHash: hashOf("db", PLAN),
			}),
		],
		{ expectedSeq: 4 },
	);
	await assign(ADA, "adopted", "crashed", "resolved");
	now += 31 * MINUTE;
	const ada = await world.signIn("ada");
	const read = async (path: string) =>
		words(await (await ada.get(path)).text());
	expect((await read(LIST)).match(/· Stale/gu)).toHaveLength(3);
	const adopted = await read(`${LIST}/adopted`);
	expect(adopted).toContain("Plan check Not known");
	expect(adopted).toContain("db is provisioned, but its specification is not");
	expect(await read(`${LIST}/crashed`)).not.toContain("changes nothing");
});

it("keeps ports, kept resources and reopened plans accurate", async () => {
	const ported: DeploymentPlan = {
		...PLAN,
		resources: PLAN.resources.map((resource) => ({
			...resource,
			port: resource.name === "db" ? "data.kv" : resource.port,
		})),
	};
	await record("ported", [
		...deployedShop("ported"),
		planned("ported", ported),
	]);
	await record("kept", [...deployedShop("kept"), planned("kept", only("db"))]);
	await record("reopened", [
		...deployedShop("reopened"),
		destroyed("reopened", "web"),
		destroyed("reopened", "db"),
		{
			type: CLOUD_EVENTS.DeploymentReopened,
			data: { deploymentId: "reopened" },
		},
	]);
	await record("legacy", [
		requested("legacy"),
		planned("legacy"),
		resourceProvisioning({
			deploymentId: "legacy",
			resourceId: "db",
			execId: "db",
			programHash: "sha256:program",
			providerId: "postgres-yard",
		}),
		resourceProvisioned({
			deploymentId: "legacy",
			resourceId: "db",
			outputs: {},
			execId: "db",
		}),
	]);
	await assign(ADA, "ported", "kept", "reopened", "legacy");
	const ada = await world.signIn("ada");
	const read = async (project: string) =>
		words(await (await ada.get(`${LIST}/${project}`)).text());
	expect(await read("ported")).toContain(
		"postgres-yard eu-west-1 data.sql postgres-yard (planned) eu-west-1 data.kv",
	);
	expect(await read("kept")).toContain("web Uses: db");
	expect(await read("reopened")).toContain(
		"postgres-yard (planned) eu-west-1 data.sql Destroyed",
	);
	expect(await read("legacy")).toContain(
		"postgres-yard Not recorded Not recorded Provisioned",
	);
});

it("explains an uncertain result and a rejected plan", async () => {
	await record("unsure", [
		...deployedShop("unsure"),
		resourceFailed({
			deploymentId: "unsure",
			resourceId: "db",
			reason: "the provider <timed out>",
			classification: "fatal",
			crossedNoGoThreshold: false,
			requiresReconciliation: true,
			reconciliationOperation: "apply",
		}),
	]);
	await record("refused", [
		requested("refused"),
		deploymentPlanRejected({
			deploymentId: "refused",
			reason: "No Yard fits",
			remediations: [
				{
					resource: "db",
					code: "no-provider",
					requiredPort: "data.sql",
					requiredFeatures: [],
					missing: [],
					remediation: "Add a Yard with data.sql",
				},
			],
		}),
	]);
	await assign(ADA, "unsure", "refused");
	const ada = await world.signIn("ada");
	const unsure = await (await ada.get(`${LIST}/unsure`)).text();
	expect(words(unsure)).toContain("Status Needs attention");
	expect(words(unsure)).toContain("Plan check Not known");
	expect(words(unsure)).toContain("data.sql Outcome unknown · recorded");
	expect(unsure).toContain("the provider &lt;timed out&gt;");
	const refused = words(await (await ada.get(`${LIST}/refused`)).text());
	expect(refused).toContain("Plan rejected No Yard fits");
	expect(refused).toContain("Add a Yard with data.sql");
	expect(refused).toContain("No resources are recorded");
});

it("keeps the list when one record cannot be read", async () => {
	await record("shop", deployedShop("shop"));
	await record("broken", [
		{ type: "deployment.TransitionStarted", data: { deploymentId: "broken" } },
	]);
	await assign(ADA, "shop", "broken");
	const ada = await world.signIn("ada");
	const list = words(await (await ada.get(LIST)).text());
	expect(list).toContain("broken Unavailable · its record could not be read");
	expect(list).toContain("shop Deployed");
	expect(unreadable).toHaveLength(1);
	expect((await ada.get(`${LIST}/broken`)).status).toBe(500);
	expect(world.reported).toHaveLength(1);
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"explores a deployment by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		await record("shop", deployedShop("shop"));
		await record("stuck", [
			requested("stuck"),
			planned("stuck"),
			provisioning("stuck", "db"),
		]);
		await assign(ADA, "shop", "stuck");
		now += 60 * MINUTE;
		const context = await browser.newContext({
			viewport: { width, height },
			colorScheme,
		});
		const page = await context.newPage();
		const problems: string[] = [];
		page.on("console", (message) => {
			if (message.type() === "error") problems.push(message.text());
		});
		const follow = async (name: string) => {
			await tabTo(page, name);
			await page.keyboard.press("Enter");
		};
		const heading = (name: string) =>
			page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
		await page.goto(`${world.origin}${LIST}`);
		await follow("Continue with example");
		await heading("Deployments");
		await inspect(page, width);
		await follow("shop");
		await heading("shop");
		await inspect(page, width);
		await follow("db");
		await page.locator("#stage-0:target").waitFor();
		await follow("All deployments");
		await heading("Deployments");
		await follow("stuck");
		await heading("stuck");
		await inspect(page, width);
		expect(problems).toEqual([]);
		await context.close();
	},
	60_000,
);
