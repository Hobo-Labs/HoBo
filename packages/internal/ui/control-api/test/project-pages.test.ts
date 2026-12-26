import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrganizations } from "@hobo/control-plane/organizations";
import {
	openProjectHost,
	type ProjectDeployments,
	type ProjectHost,
	type ProjectTeardown,
	projectStream,
} from "@hobo/control-plane/projects";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { projectPages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const LIST = "/console/projects";
const ADA = { tenant: "acme", principal: "idp.example/ada" };
const BO = "idp.example/bo";

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;
let host: ProjectHost;
let resources: string[];
let evidence: string[];
let teardown: () => Promise<ProjectTeardown>;

const organizations = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => true,
	});

const deployments = (): ProjectDeployments => ({
	inspect: async () => ({
		standing: resources.length > 0 ? "held" : "none",
		resources: resources.map((name) => ({
			name,
			kind: "kv",
			provider: "local",
			holdsData: true,
		})),
	}),
	async teardown(_project, given) {
		evidence = given.map(
			({ resourceId, statement }) => `${resourceId}=${statement}`,
		);
		return teardown();
	},
});

async function destroy(): Promise<ProjectTeardown> {
	const destroyed = resources;
	resources = [];
	return { status: "destroyed", destroyed };
}

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-projects-"));
	store = createRuntimeLocalEventStore({ dataDir: join(directory, "store") });
	resources = ["sessions"];
	evidence = [];
	teardown = destroy;
	host = openProjectHost({
		store,
		newId: randomUUID,
		deployments,
		report: (error) => {
			throw error;
		},
	});
	world = await openConsoleWorld(
		projectPages({ organizations, projects: (session) => host.as(session) }),
		{ ada: ["acme"], bo: ["acme"], cy: ["globex"] },
	);
});
afterEach(async () => {
	await host.idle();
	await world.close();
	store.close();
	await rm(directory, { recursive: true, force: true });
});

async function placed(role: "operator" | "viewer" = "viewer") {
	const owners = organizations(ADA);
	const { id } = await owners.create("Acme <Shipping>");
	await owners.setMember(id, BO, role);
	const { workspaces } = await owners.createWorkspace(id, "Production");
	const place = `${id}/${workspaces[0]?.id ?? ""}`;
	await host.as(ADA).create(id, workspaces[0]?.id ?? "", "shop", "Shop");
	return { id, place, path: `${LIST}/${id}/shop` };
}

const settings = { name: "Taken", description: "", protected: "on" };
const removal = {
	confirm: "shop",
	"kind:sessions": "waiver",
	"detail:sessions": "test data",
};

async function shown(
	client: Awaited<ReturnType<typeof world.signIn>>,
	at: string,
) {
	const page = await (await client.get(at)).text();
	return /name="shown" value="([^"]+)"/u.exec(page)?.[1] ?? "";
}

const alertIn = async (answer: Response) =>
	/class="alert"[^>]*>([^<]+)/u.exec(await answer.text())?.[1];

it("shows a tenant nothing of another tenant's projects", async () => {
	const { id, place, path } = await placed();
	const before = await host.as(ADA).list(id);
	const cy = await world.signIn("cy");
	const list = await (await cy.get(LIST)).text();
	expect(list).not.toContain("Shop");
	const _csrf = await cy.csrf(LIST);
	const answers = await Promise.all([
		cy.get(path),
		cy.get(`${path}/delete`),
		cy.post(LIST, { _csrf, workspace: place, project: "x", name: "X" }),
		cy.post(`${path}/settings`, { _csrf, ...settings }),
		cy.post(`${path}/archive`, { _csrf }),
		cy.post(`${path}/restore`, { _csrf }),
		cy.post(`${path}/delete`, { _csrf, ...removal }),
	]);
	expect(answers.map(({ status }) => status)).toEqual(Array(7).fill(404));
	for (const answer of answers)
		expect(await answer.text()).not.toMatch(/Shipping|Production/u);
	expect(await host.as(ADA).list(id)).toEqual(before);
	expect(resources).toEqual(["sessions"]);
});

it.each([
	["viewer", [403, 403, 403, 403], ["Save settings", "Archive project"]],
	["operator", [303, 303, 403, 403], ["Delete project"]],
] as const)("limits a %s to that role", async (role, statuses, hidden) => {
	const { path } = await placed(role);
	const bo = await world.signIn("bo");
	const _csrf = await bo.csrf(LIST);
	const page = await (await bo.get(path)).text();
	for (const action of hidden) expect(page).not.toContain(action);
	const answers = [
		await bo.post(`${path}/settings`, {
			_csrf,
			...settings,
			protected: "off",
			shown: await shown(bo, path),
		}),
		await bo.post(`${path}/archive`, { _csrf }),
		await bo.get(`${path}/delete`),
		await bo.post(`${path}/delete`, { _csrf, ...removal }),
	];
	expect(answers.map(({ status }) => status)).toEqual(statuses);
	expect(resources).toEqual(["sessions"]);
});

it("sends a visitor without a session to the sign-in", async () => {
	const { path } = await placed();
	for (const at of [LIST, path, `${path}/delete`]) {
		const answer = await world.visit(at);
		expect(await answer.text()).not.toContain("Shop");
		expect(answer.status === 303 || answer.status === 401).toBe(true);
	}
	const forged = await world.visit(`${path}/delete`, {
		method: "POST",
		headers: { origin: world.origin },
		body: new URLSearchParams(removal),
	});
	expect(forged.status).not.toBe(200);
	expect(resources).toEqual(["sessions"]);
});

it("refuses a deletion that is not confirmed or is protected", async () => {
	const { id, path } = await placed();
	const ada = await world.signIn("ada");
	const _csrf = await ada.csrf(LIST);
	const refused = async (fields: Record<string, string>) => {
		const answer = await ada.post(`${path}/delete`, { _csrf, ...fields });
		return [answer.status, await alertIn(answer)];
	};
	expect(await refused({ ...removal, confirm: "Shop" })).toEqual([
		400,
		expect.stringContaining("does not match"),
	]);
	expect(
		await refused({
			...removal,
			"kind:sessions": "backup",
			"detail:sessions": "two words",
		}),
	).toEqual([400, expect.stringContaining("recovery statement for sessions")]);
	expect(await refused({ ...removal, "detail:sessions": " " })).toEqual([
		400,
		expect.stringContaining("Say how to recover sessions"),
	]);
	await host.as(ADA).configure(id, "shop", {
		name: "Shop",
		description: "",
		protected: true,
	});
	expect(await refused(removal)).toEqual([
		409,
		expect.stringContaining("Deletion protection is on"),
	]);
	expect(resources).toEqual(["sessions"]);
	expect((await host.as(ADA).get(id, "shop")).deletion).toBeUndefined();
});

it("shows a pending, a failed and a finished deletion apart", async () => {
	const { path } = await placed();
	const ada = await world.signIn("ada");
	const _csrf = await ada.csrf(LIST);
	const heading = async (at = path) =>
		/<h2 id="status">([^<]+)/u.exec(await (await ada.get(at)).text())?.[1];
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	teardown = async () => {
		await held;
		return {
			status: "needs-human",
			destroyed: [],
			reason: "the provider <refused>",
			missingEvidence: ["sessions"],
		};
	};
	await ada.post(`${path}/delete`, {
		_csrf,
		...removal,
		shown: await shown(ada, `${path}/delete`),
	});
	const pending = await (await ada.get(path)).text();
	expect(pending).toContain('<h2 id="status">Deleting</h2>');
	expect(pending).not.toMatch(/Save settings|Continue deletion/u);
	expect((await ada.get(`${path}/delete`)).status).toBe(409);
	release();
	await host.idle();
	const failed = await (await ada.get(path)).text();
	expect(failed).toContain('<h2 id="status">Deletion failed</h2>');
	expect(failed).toContain("the provider &lt;refused&gt;");
	expect(failed).toContain("Resources that remain: sessions.");
	expect(failed).toContain("Continue deletion");
	teardown = destroy;
	await ada.post(`${path}/delete`, {
		_csrf,
		...removal,
		shown: await shown(ada, `${path}/delete`),
	});
	await host.idle();
	expect(await heading()).toBe("Deleted");
	expect(evidence).toEqual(["sessions=waiver:test data"]);
	const finished = await (await ada.get(path)).text();
	expect(finished).toContain("Resources deleted: sessions.");
	expect(finished).not.toMatch(/Save settings|Continue deletion/u);
});

it("keeps protection that somebody turned on after the page was opened", async () => {
	const { id, path } = await placed("operator");
	const bo = await world.signIn("bo");
	const stale = {
		_csrf: await bo.csrf(LIST),
		name: "Storefront",
		description: "",
		protected: "off",
		shown: await shown(bo, path),
	};
	const guarded = { name: "Shop", description: "", protected: true };
	await host.as(ADA).configure(id, "shop", guarded);
	const answer = await bo.post(`${path}/settings`, stale);
	expect(answer.status).toBe(409);
	expect(await alertIn(answer)).toContain("were not saved");
	expect(await host.as(ADA).get(id, "shop")).toMatchObject(guarded);
});

it.each([
	["a deployment", [], ["web"]],
	["another resource", ["sessions"], ["sessions", "web"]],
])(
	"deletes nothing when %s appears after the review",
	async (_what, before, after) => {
		const { id, path } = await placed();
		resources = [...before];
		const ada = await world.signIn("ada");
		const _csrf = await ada.csrf(LIST);
		const reviewed = await shown(ada, `${path}/delete`);
		resources = [...after];
		const answer = await ada.post(`${path}/delete`, {
			_csrf,
			...removal,
			shown: reviewed,
		});
		expect(answer.status).toBe(409);
		expect(await alertIn(answer)).toContain("Review them again");
		await host.idle();
		expect(resources).toEqual(after);
		expect((await host.as(ADA).get(id, "shop")).deletion).toBeUndefined();
	},
);

it("says how to reach protection that the settings no longer show", async () => {
	const { id, place, path } = await placed();
	const held = host.as(ADA);
	await held.configure(id, "shop", {
		name: "Shop",
		description: "",
		protected: true,
	});
	await held.archive(id, "shop");
	const ada = await world.signIn("ada");
	const page = async () => (await ada.get(path)).text();
	expect(await page()).toContain("Restore this project, then turn");
	await held.restore(id, "shop");
	await store.append(
		projectStream(ADA.tenant),
		[
			{
				type: "project.DeletionRequested",
				data: { organization: id, project: "shop", deletion: "left" },
			},
		],
		{
			expectedSeq: 4,
			tenant: ADA.tenant,
			actor: { kind: "user", id: ADA.principal },
		},
	);
	await organizations(ADA).unassignProject(
		id,
		place.split("/")[1] ?? "",
		"shop",
	);
	expect(await page()).toContain("Add this project to a workspace");
});

it("warns that a deletion reaches no deployment under another ID", async () => {
	const { path } = await placed();
	resources = [];
	const ada = await world.signIn("ada");
	expect(await (await ada.get(`${path}/delete`)).text()).toContain(
		"No deployment is recorded under the ID shop",
	);
});

it("offers to continue a deletion that a restart interrupted", async () => {
	const { id, path } = await placed();
	await store.append(
		projectStream(ADA.tenant),
		[
			{
				type: "project.DeletionRequested",
				data: { organization: id, project: "shop", deletion: "left" },
			},
		],
		{
			expectedSeq: 1,
			tenant: ADA.tenant,
			actor: { kind: "user", id: ADA.principal },
		},
	);
	const ada = await world.signIn("ada");
	const page = await (await ada.get(path)).text();
	expect(page).toContain('<h2 id="status">Deletion stopped midway</h2>');
	expect(page).toContain("Continue deletion");
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"manages a project by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		const owners = organizations(ADA);
		const { id } = await owners.create("Acme");
		await owners.createWorkspace(id, "Production");
		const context = await browser.newContext({
			viewport: { width, height },
			colorScheme,
		});
		const page = await context.newPage();
		const problems: string[] = [];
		page.on("console", (message) => {
			if (message.type() === "error") problems.push(message.text());
		});
		const heading = (name: string, level = 1) =>
			page.getByRole("heading", { name, exact: true, level }).waitFor();
		const type = async (label: string, value: string) => {
			await tabTo(page, label);
			await page.keyboard.press("ControlOrMeta+A");
			await page.keyboard.type(value);
		};
		const follow = async (name: string) => {
			await tabTo(page, name);
			await page.keyboard.press("Enter");
		};
		await page.goto(`${world.origin}${LIST}`);
		await follow("Continue with example");
		await heading("Projects");
		await inspect(page, width);
		await type("Project name", "Shop");
		await type("Project ID", "shop");
		await page.keyboard.press("Enter");
		await heading("Shop");
		await inspect(page, width);
		await type("Project name", "Storefront");
		await type("Description", "Sells things");
		await page.keyboard.press("Enter");
		await heading("Storefront");
		await page.getByText("Sells things", { exact: true }).waitFor();
		await follow("Archive project");
		await heading("Archived", 2);
		await inspect(page, width);
		await follow("Restore project");
		await heading("Active", 2);
		await follow("Delete project");
		await heading("Delete Storefront");
		await inspect(page, width);
		await tabTo(page, "Reference or reason for sessions");
		await page.keyboard.type("snapshot-1");
		await type("Type shop to confirm", "shop");
		await follow("Delete project");
		await heading("Storefront");
		await host.idle();
		await page.reload();
		await heading("Deleted", 2);
		await inspect(page, width);
		expect(evidence).toEqual(["sessions=backup:snapshot-1"]);
		await follow("All projects");
		await heading("Deleted", 2);
		await inspect(page, width);
		expect(problems).toEqual([]);
		await context.close();
	},
	60_000,
);
