import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrganizations } from "@hobo/control-plane/organizations";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { organizationPages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { openBrowser, openVisitor } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const LIST = "/console/organizations";
const ADA = { tenant: "acme", principal: "idp.example/ada" };
const BO = "idp.example/bo";

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;

const open = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async (project) => project !== "not-yours",
	});

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-organizations-"));
	store = createRuntimeLocalEventStore({ dataDir: join(directory, "store") });
	world = await openConsoleWorld(organizationPages(open), {
		ada: ["acme"],
		bo: ["acme"],
		cy: ["globex"],
	});
});
afterEach(async () => {
	await world.close();
	store.close();
	await rm(directory, { recursive: true, force: true });
});

async function staffed(role: "operator" | "viewer") {
	const { id } = await open(ADA).create("Acme <Shipping>");
	await open(ADA).setMember(id, BO, role);
	const held = await open(ADA).createWorkspace(id, "Production");
	const workspace = held.workspaces[0]?.id ?? "";
	await open(ADA).assignProject(id, workspace, "shop");
	const path = `${LIST}/${id}`;
	return { id, path, workspace: `${path}/workspaces/${workspace}` };
}

it("shows a tenant nothing of another tenant's organizations", async () => {
	const { path, workspace } = await staffed("viewer");
	const before = await open(ADA).list();
	const cy = await world.signIn("cy");
	expect(await (await cy.get(LIST)).text()).toContain(
		"You belong to no organization yet",
	);
	const _csrf = await cy.csrf(LIST);
	const answers = await Promise.all([
		cy.get(path),
		cy.get(workspace),
		cy.post(`${path}/rename`, { _csrf, name: "Taken over" }),
		cy.post(`${path}/workspaces`, { _csrf, name: "Extra" }),
		cy.post(`${workspace}/rename`, { _csrf, name: "Extra" }),
		cy.post(`${workspace}/remove`, { _csrf }),
		cy.post(`${workspace}/projects`, { _csrf, project: "other" }),
		cy.post(`${workspace}/projects/remove`, { _csrf, project: "shop" }),
	]);
	expect(answers.map(({ status }) => status)).toEqual(Array(8).fill(404));
	for (const answer of answers) {
		const page = await answer.text();
		expect(page).not.toContain("Shipping");
		expect(page).not.toContain("Production");
	}
	expect(await open(ADA).list()).toEqual(before);
});

it.each([
	["viewer", [403, 403, 403], ["Create workspace", "Add project"]],
	["operator", [403, 303, 303], ["Rename organization"]],
] as const)("limits an %s to that role", async (role, statuses, hidden) => {
	const { path, workspace } = await staffed(role);
	const bo = await world.signIn("bo");
	const _csrf = await bo.csrf(LIST);
	const pages = [await bo.get(path), await bo.get(workspace)];
	const text = (await Promise.all(pages.map((page) => page.text()))).join("");
	for (const action of hidden) expect(text).not.toContain(action);
	const answers = [
		await bo.post(`${path}/rename`, { _csrf, name: "Mine" }),
		await bo.post(`${path}/workspaces`, { _csrf, name: "Staging" }),
		await bo.post(`${workspace}/projects`, { _csrf, project: "blog" }),
	];
	expect(answers.map(({ status }) => status)).toEqual(statuses);
});

it("explains a change it refuses", async () => {
	const { path, workspace } = await staffed("viewer");
	const ada = await world.signIn("ada");
	const _csrf = await ada.csrf(LIST);
	const refused = async (to: string, fields: Record<string, string>) => {
		const answer = await ada.post(to, { _csrf, ...fields });
		const page = await answer.text();
		return [answer.status, /class="alert"[^>]*>([^<]+)/u.exec(page)?.[1]];
	};
	expect(await refused(LIST, { name: " " })).toEqual([
		400,
		expect.stringContaining("not valid"),
	]);
	expect(await refused(LIST, { name: "acme <shipping>" })).toEqual([
		409,
		expect.stringContaining("already in use"),
	]);
	expect(await refused(`${workspace}/remove`, {})).toEqual([
		409,
		expect.stringContaining("still has projects"),
	]);
	expect(
		await refused(`${workspace}/projects`, { project: "not-yours" }),
	).toEqual([409, expect.stringContaining("cannot be added")]);
	expect((await ada.get(`${path}/workspaces/missing`)).status).toBe(404);
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"manages an organization by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		const visitor = await openVisitor(browser, {
			width,
			height,
			colorScheme,
		});
		const { page } = visitor;
		const submit = async (label: string, value: string) => {
			await visitor.replace(label, value);
			await visitor.enter();
		};
		await visitor.open(`${world.origin}${LIST}`);
		await visitor.follow("Continue with example");
		await visitor.heading("Organizations");
		await visitor.inspect();
		await submit("Organization name", "Acme");
		await visitor.heading("Acme");
		await submit("New workspace name", "Staging");
		await page.getByRole("link", { name: "Staging" }).waitFor();
		await visitor.inspect();
		await visitor.follow("Staging");
		await visitor.heading("Staging");
		await submit("Project ID", "shop");
		await page.getByText("shop", { exact: true }).waitFor();
		await visitor.inspect();
		await submit("Workspace name", "Production");
		await visitor.heading("Production");
		await visitor.follow("Remove shop from this workspace");
		await page.getByText("No projects in this workspace yet.").waitFor();
		await visitor.follow("Remove workspace");
		await visitor.heading("Acme");
		await page.getByText("No workspaces yet.").waitFor();
		await submit("Organization name", "Acme Ltd");
		await visitor.heading("Acme Ltd");
		expect(visitor.problems).toEqual([]);
		expect(await open(ADA).list()).toMatchObject([
			{ name: "Acme Ltd", workspaces: [] },
		]);
		await visitor.close();
	},
	60_000,
);
