import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	openOrganizations,
	organizationStream,
	type Role,
} from "@hobo/control-plane/organizations";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { organizationPages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const LIST = "/console/organizations";
const JOIN = `${LIST}/join`;
const ADA = "idp.example/ada";
const BO = "idp.example/bo";
const DI = "idp.example/di";

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;

const open = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => true,
	});
const ada = () => open({ tenant: "acme", principal: ADA });

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-members-"));
	store = createRuntimeLocalEventStore({ dataDir: join(directory, "store") });
	world = await openConsoleWorld(organizationPages(open), {
		ada: ["acme"],
		bo: ["acme"],
		cy: ["globex"],
		di: ["acme"],
	});
});
afterEach(async () => {
	await world.close();
	store.close();
	await rm(directory, { recursive: true, force: true });
});

async function staffed(role: Role) {
	const { id } = await ada().create("Acme <Shipping>");
	await ada().setMember(id, BO, role);
	const organization = `${LIST}/${id}`;
	return { id, organization, members: `${organization}/members` };
}

const codeOn = (page: string) => /<code>([^<]+)</u.exec(page)?.[1] ?? "";

it("applies a role change and a removal to the member's next request", async () => {
	const { organization, members } = await staffed("operator");
	const owner = await world.signIn("ada");
	const member = await world.signIn("bo");
	const _csrf = await owner.csrf(LIST);
	const token = await member.csrf(LIST);
	const create = async (name: string) =>
		(await member.post(`${organization}/workspaces`, { _csrf: token, name }))
			.status;
	expect(await create("First")).toBe(303);
	const lowered = await owner.post(`${members}/role`, {
		_csrf,
		principal: BO,
		role: "viewer",
	});
	expect(lowered.status).toBe(303);
	expect(await create("Second")).toBe(403);
	expect((await member.get(organization)).status).toBe(200);
	await owner.post(`${members}/remove`, { _csrf, principal: BO });
	expect(await create("Third")).toBe(404);
	expect((await member.get(organization)).status).toBe(404);
	const outdated = await owner.post(`${members}/role`, {
		_csrf,
		principal: BO,
		role: "owner",
	});
	expect(outdated.status).toBe(409);
	expect((await member.get(organization)).status).toBe(404);
});

it.each([
	["bo", "viewer", 403],
	["bo", "operator", 403],
	["cy", "viewer", 404],
] as const)(
	"refuses every change by %s next to an %s",
	async (person, role, status) => {
		const { id, members } = await staffed(role);
		const { invitation } = await ada().invite(id, "viewer");
		const before = await ada().get(id);
		const other = await world.signIn(person);
		const _csrf = await other.csrf(LIST);
		const page = await other.get(members);
		expect(page.status).toBe(status === 403 ? 200 : 404);
		const shown = await page.text();
		for (const hidden of ["Save role", "Remove", "Invitations"])
			expect(shown).not.toContain(hidden);
		const answers = await Promise.all([
			other.post(`${members}/role`, { _csrf, principal: BO, role: "owner" }),
			other.post(`${members}/remove`, { _csrf, principal: ADA }),
			other.post(`${members}/invitations`, { _csrf, role: "operator" }),
			other.post(`${members}/invitations/cancel`, {
				_csrf,
				invitation: invitation.id,
			}),
		]);
		expect(answers.map((answer) => answer.status)).toEqual(
			Array(4).fill(status),
		);
		for (const answer of answers)
			expect(await answer.text()).not.toContain("Shipping");
		expect(await ada().get(id)).toEqual(before);
	},
);

it("keeps the only owner", async () => {
	const { id, members } = await staffed("viewer");
	const owner = await world.signIn("ada");
	const _csrf = await owner.csrf(LIST);
	expect(await (await owner.get(members)).text()).toContain("The only owner.");
	const refused = [
		await owner.post(`${members}/remove`, { _csrf, principal: ADA }),
		await owner.post(`${members}/role`, {
			_csrf,
			principal: ADA,
			role: "viewer",
		}),
	];
	expect(refused.map(({ status }) => status)).toEqual([409, 409]);
	expect((await ada().get(id)).members[0]).toEqual({
		principal: ADA,
		role: "owner",
	});
});

it("hands over a code that one person of the account can use once", async () => {
	const { id, organization, members } = await staffed("viewer");
	const owner = await world.signIn("ada");
	const _csrf = await owner.csrf(LIST);
	const asOwner = await owner.post(`${members}/invitations`, {
		_csrf,
		role: "owner",
	});
	expect(asOwner.status).toBe(400);
	const issued = await owner.post(`${members}/invitations`, {
		_csrf,
		role: "operator",
	});
	expect([issued.status, issued.headers.get("cache-control")]).toEqual([
		200,
		"no-store",
	]);
	const code = codeOn(await issued.text());
	expect(code).toMatch(/^[\w-]{43}$/u);
	expect(await (await owner.get(members)).text()).not.toContain(code);

	const join = async (person: string) => {
		const visitor = await world.signIn(person);
		const answer = await visitor.post(JOIN, {
			_csrf: await visitor.csrf(JOIN),
			code: ` ${code}\n`,
		});
		return [answer.status, answer.headers.get("location")];
	};
	expect(await join("cy")).toEqual([404, null]);
	expect(await join("bo")).toEqual([409, null]);
	expect(await join("di")).toEqual([303, organization]);
	expect((await ada().get(id)).members).toContainEqual({
		principal: DI,
		role: "operator",
	});
	await ada().removeMember(id, DI);
	expect(await join("di")).toEqual([404, null]);

	const audit = [];
	for await (const { type, actor, ts } of store.read(
		organizationStream("acme"),
	)) {
		expect(Date.parse(ts)).toBeGreaterThan(0);
		audit.push([type, actor.id]);
	}
	expect(audit.slice(-3)).toEqual([
		["organization.MemberInvited", ADA],
		["organization.InvitationAccepted", DI],
		["organization.MemberRemoved", ADA],
	]);
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"manages members by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		const { id, organization } = await staffed("viewer");
		const enter = async (person: string) => {
			world.state.person = person;
			const context = await browser.newContext({
				viewport: { width, height },
				colorScheme,
			});
			const page = await context.newPage();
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
			await heading("Organizations");
			return { page, follow, heading, close: () => context.close() };
		};
		const problems: string[] = [];
		const owner = await enter("ada");
		await owner.page.goto(`${world.origin}${organization}`);
		await owner.follow("Manage members");
		await owner.heading("Members");
		await inspect(owner.page, width);
		await tabTo(owner.page, `Role of ${BO}`);
		await owner.page.keyboard.type("Op");
		await owner.follow(`Save role of ${BO}`);
		await owner.page.getByText("operator", { exact: true }).waitFor();
		await owner.follow("Create invitation code");
		await owner.heading("Invitation code");
		await inspect(owner.page, width);
		const code = (await owner.page.locator("code").textContent()) ?? "";

		const guest = await enter("di");
		await guest.follow("Join with an invitation code");
		await guest.heading("Join an organization");
		await inspect(guest.page, width);
		await tabTo(guest.page, "Invitation code");
		await guest.page.keyboard.type(code);
		await guest.page.keyboard.press("Enter");
		await guest.heading("Acme <Shipping>");
		await guest.close();

		await owner.follow("Back to members");
		await owner.page.getByRole("heading", { name: DI }).waitFor();
		await owner.follow(`Remove ${DI}`);
		await inspect(owner.page, width);
		await owner.follow(`Confirm removal of ${DI}`);
		await owner.page
			.getByRole("heading", { name: DI })
			.waitFor({ state: "detached" });
		await owner.follow("Create invitation code");
		await owner.heading("Invitation code");
		const reference =
			/find invitation (\S{8}) on/u.exec(
				(await owner.page.locator("main").textContent()) ?? "",
			)?.[1] ?? "";
		await owner.follow("Back to members");
		await owner.page
			.getByRole("heading", { name: `${reference}: viewer` })
			.waitFor();
		await inspect(owner.page, width);
		await owner.follow(`Cancel invitation ${reference}`);
		await owner.page.getByText("No open invitations.").waitFor();
		expect(problems).toEqual([]);
		expect(await ada().get(id)).toMatchObject({
			members: [
				{ principal: ADA, role: "owner" },
				{ principal: BO, role: "operator" },
			],
			invitations: [],
		});
		await owner.close();
	},
	60_000,
);
