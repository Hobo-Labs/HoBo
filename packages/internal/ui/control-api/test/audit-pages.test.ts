import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAuditTrail } from "@hobo/control-plane/audit";
import { openOrganizations } from "@hobo/control-plane/organizations";
import type { EventInput, PrincipalRef } from "@hobo/core";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { auditPages } from "../src/console-pages/index.js";
import { type ConsoleSession, createControlApiServer } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const AUDIT = "/console/audit";
const ADA = { tenant: "acme", principal: "idp.example/ada" };
const BO = "idp.example/bo";
const DEPLOYER: PrincipalRef = {
	kind: "agent",
	id: "deployer",
	delegatedBy: { kind: "user", id: ADA.principal },
};
const PLAIN = "correct-horse-battery";
const TOKEN = `ghp_${"a1B2".repeat(9)}`;

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;

const organizationsOf = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => true,
	});

const pages = auditPages((member) => {
	const organizations = organizationsOf(member);
	const { tenant } = member;
	const trail = openAuditTrail({
		tenant,
		organizations,
		journal: store,
		deployments: store,
	});
	return { organizations, trail };
});

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-audit-"));
	store = createRuntimeLocalEventStore({
		dataDir: join(directory, "yards", "local"),
		clock: { now: () => new Date().toISOString() },
	});
	world = await openConsoleWorld(pages, {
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

async function owned(name = "Acme", project = "shop") {
	const organizations = organizationsOf(ADA);
	const { id } = await organizations.create(name);
	const { workspaces } = await organizations.createWorkspace(id, "Main");
	await organizations.assignProject(id, workspaces[0]?.id ?? "", project);
	return { id, organizations };
}

const record = (project: string, events: EventInput[], expectedSeq = 0) =>
	store.append(`deployment:${project}`, events, {
		expectedSeq,
		actor: DEPLOYER,
		tenant: ADA.tenant,
	});

const provisioned = (resourceId: string): EventInput => ({
	type: "resource.Provisioned",
	data: { resourceId },
});

const actionsOn = (page: string) =>
	[...page.matchAll(/<h3>([^<]+)<\/h3>/gu)].map(([, action]) => action);

it("finds an event by who, resource and time", async () => {
	const { id, organizations } = await owned();
	await organizations.setMember(id, BO, "viewer");
	await record("shop", [provisioned("orders"), provisioned("cache")]);
	const ada = await world.signIn("ada");
	const found = async (query: Record<string, string>) =>
		actionsOn(
			await (await ada.get(`${AUDIT}?${new URLSearchParams(query)}`)).text(),
		);

	expect(await found({})).toHaveLength(6);
	expect(await found({ actor: "DEPLOYER" })).toHaveLength(2);
	expect(await found({ resource: "orders" })).toEqual(["resource.Provisioned"]);
	expect(await found({ resource: BO })).toEqual(["organization.MemberSet"]);
	expect(await found({ actor: "ada", action: "Created" })).toEqual([
		"organization.WorkspaceCreated",
		"organization.Created",
	]);
	const minute = (offset: number) =>
		new Date(Date.now() + offset).toISOString().slice(0, 16);
	const hour = 3_600_000;
	expect(
		await found({
			resource: "orders",
			from: minute(-hour),
			until: minute(hour),
		}),
	).toHaveLength(1);
	expect(await found({ from: minute(hour) })).toEqual([]);
	expect(await found({ until: minute(-hour) })).toEqual([]);
});

it("pages through the events and keeps the search", async () => {
	await owned();
	await record(
		"shop",
		Array.from({ length: 120 }, (_, index) => provisioned(`r${index}`)),
	);
	const ada = await world.signIn("ada");
	const seen: string[] = [];
	let next: string | undefined = `${AUDIT}?action=resource.`;
	while (next !== undefined) {
		const page = await (await ada.get(next)).text();
		seen.push(
			...[...page.matchAll(/<dd>(r\d+)<\/dd>/gu)].map(([, id]) => id ?? ""),
		);
		expect(page.includes("Newest events")).toBe(next.includes("before="));
		next = /href="([^"]+)">Older events/u
			.exec(page)?.[1]
			?.replaceAll("&amp;", "&");
	}
	expect(seen).toEqual(
		Array.from({ length: 120 }, (_, index) => `r${119 - index}`),
	);
});

it("is closed to everyone but an owner of that organization", async () => {
	const { id, organizations } = await owned("Acme <Shipping>");
	await record("shop", [provisioned("orders")]);
	const path = `${AUDIT}?organization=${id}`;
	const signedOut = await world.visit(path);
	expect(await signedOut.text()).not.toContain("orders");
	for (const role of ["operator", "viewer"] as const) {
		await organizations.setMember(id, BO, role);
		const bo = await world.signIn("bo");
		const refused = await bo.get(path);
		expect(refused.status).toBe(403);
		expect(await refused.text()).not.toContain("orders");
		const landing = await (await bo.get(AUDIT)).text();
		expect(landing).toContain("You own no organization");
		expect(landing).not.toContain("Shipping");
	}
	await organizations.removeMember(id, BO);
	for (const person of ["bo", "cy"]) {
		const answer = await (await world.signIn(person)).get(path);
		expect(answer.status).toBe(404);
		const page = await answer.text();
		expect(page).not.toContain("orders");
		expect(page).not.toContain("Shipping");
	}
	expect(await (await (await world.signIn("cy")).get(AUDIT)).text()).toContain(
		"You own no organization",
	);
	expect(world.reported).toEqual([]);
});

it("refuses a search it cannot read", async () => {
	await owned();
	const ada = await world.signIn("ada");
	for (const query of [
		{ actor: "x".repeat(201) },
		{ from: "yesterday" },
		{ before: "nothing" },
	]) {
		const answer = await ada.get(`${AUDIT}?${new URLSearchParams(query)}`);
		expect(answer.status).toBe(400);
		expect(await answer.text()).toContain("That search is not valid");
	}
	expect(world.reported).toEqual([]);
});

it("never shows a secret on the page or in the credential audit", async () => {
	await owned();
	await record("shop", [
		{
			type: "deployment.Requested",
			data: { deploymentId: "shop", config: { password: PLAIN } },
		},
		{ type: "resource.Failed", data: { resourceId: TOKEN, reason: PLAIN } },
		{
			type: "token.Granted",
			data: {
				grantId: "g1",
				tokenRef: TOKEN,
				secret: PLAIN,
				scope: {
					port: "db",
					resource: `postgres://ada:${PLAIN}@db.example/shop`,
					action: "write",
				},
			},
		},
		{
			type: "token.Revoked",
			data: { grantId: "g1", reason: `password=${PLAIN}` },
		},
		{ type: "config.Resolved", data: { name: TOKEN, value: PLAIN } },
	]);
	const ada = await world.signIn("ada");
	const page = await (await ada.get(AUDIT)).text();
	expect(actionsOn(page)).toHaveLength(8);
	const filtered = await (await ada.get(`${AUDIT}?credentials=true`)).text();
	expect(actionsOn(filtered)).toEqual([
		"config.Resolved",
		"token.Revoked",
		"token.Granted",
	]);
	const local = await createControlApiServer({ hoboHome: directory });
	try {
		const answer = await fetch(`${local.url}/v1/audit/credentials`);
		const audit = await answer.text();
		expect(audit).toContain('"grantId":"g1"');
		for (const text of [page, filtered, audit]) {
			expect(text).toContain("[redacted");
			expect(text).not.toContain(PLAIN);
			expect(text).not.toContain(TOKEN);
		}
	} finally {
		await local.close();
	}
});

it("shows every change of members without an invitation code", async () => {
	const { id, organizations } = await owned();
	const accepted = await organizations.invite(id, "viewer");
	const cancelled = await organizations.invite(id, "operator");
	await organizations.cancelInvitation(id, cancelled.invitation.id);
	await organizationsOf({ ...ADA, principal: BO }).acceptInvitation(
		accepted.code,
	);
	await organizations.setMember(id, BO, "operator");
	await organizations.removeMember(id, BO);
	const page = await (await (await world.signIn("ada")).get(AUDIT)).text();
	expect(actionsOn(page).slice(0, 6)).toEqual([
		"organization.MemberRemoved",
		"organization.MemberSet",
		"organization.InvitationAccepted",
		"organization.InvitationCancelled",
		"organization.MemberInvited",
		"organization.MemberInvited",
	]);
	expect(page).toContain(BO);
	expect(page).not.toContain("codeDigest");
	for (const { code, invitation } of [accepted, cancelled]) {
		expect(page).not.toContain(code);
		expect(page).not.toContain(invitation.codeDigest);
	}
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"finds an event by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		await owned();
		await owned("Globex <Labs>", "lab");
		await record("shop", [
			provisioned("orders"),
			...Array.from({ length: 60 }, () => provisioned("a".repeat(120))),
		]);
		const context = await browser.newContext({
			viewport: { width, height },
			colorScheme,
		});
		const page = await context.newPage();
		const problems: string[] = [];
		page.on("console", (message) => {
			if (message.type() === "error") problems.push(message.text());
		});
		await page.goto(`${world.origin}${AUDIT}`);
		await tabTo(page, "Continue with example");
		await page.keyboard.press("Enter");
		await page.getByRole("heading", { name: "Audit", level: 1 }).waitFor();
		await inspect(page, width);
		await page.getByRole("link", { name: "Older events" }).focus();
		await page.keyboard.press("Enter");
		await page.getByRole("link", { name: "Newest events" }).waitFor();
		await inspect(page, width);
		await tabTo(page, "Resource or project");
		await page.keyboard.type("orders");
		await page.keyboard.press("Enter");
		await page.waitForURL(/[?&]resource=orders(?:&|$)/u);
		await page.getByText("orders", { exact: true }).waitFor();
		expect(
			await page
				.getByRole("listitem")
				.filter({ has: page.locator("h3") })
				.count(),
		).toBe(1);
		await expect(
			page.getByLabel("Resource or project").inputValue(),
		).resolves.toBe("orders");
		await inspect(page, width);
		await page
			.getByLabel("Organization")
			.selectOption({ label: "Globex <Labs>" });
		await tabTo(page, "Search");
		await page.keyboard.press("Enter");
		await page.getByText("No events match this search.").waitFor();
		await inspect(page, width);
		expect(problems).toEqual([]);
		await context.close();
	},
	60_000,
);
