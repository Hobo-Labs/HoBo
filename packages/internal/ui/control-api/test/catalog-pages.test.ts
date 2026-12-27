import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createRegistryFromProviders,
	type RegistrableProvider,
} from "@hobo/control-plane";
import { openCatalogs } from "@hobo/control-plane/catalogs";
import { openOrganizations } from "@hobo/control-plane/organizations";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	onTestFinished,
} from "vitest";
import { catalogPages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const LIST = "/console/catalogs";
const ADA = { tenant: "acme", principal: "idp.example/ada" };
const BO = "idp.example/bo";
const SHARED = "@hobo/cloud-example";

const provider: RegistrableProvider = {
	id: SHARED,
	regions: ["eu"],
	capabilities: [
		{
			port: "kv",
			satisfies: () => ({ kind: "full" }),
			estimateCost: () => ({ sku: "kv", unit: "hour", marginalPrice: "0" }),
		},
	],
	capabilityManifest: () => ({
		providerId: SHARED,
		published: {},
		capabilities: { capabilities: [{ port: "kv", features: [] }] },
		cost: { facts: [] },
	}),
};
const registry = createRegistryFromProviders([provider]);

const manifest = (id: string, description = "Runs in our own <racks>.") =>
	`schema: hobo.provider-manifest/v1
provider: { id: ${id}, displayName: Our racks, homepage: "https://racks.example.com", description: "${description}" }
capabilities:
  regions: [eu]
  mappings:
    - { id: kv/racks, port: kv, resourceClass: kv, providerService: racks.kv, features: [eventual] }
`;

const listing = (outcome = "See who works today.") =>
	JSON.stringify({
		schemaVersion: "hobo.contributed-app/v1",
		id: "racks",
		title: "Staff rota",
		version: "1.0.0",
		outcome,
		contributor: { name: "Acme", url: "https://acme.example" },
		support: "https://acme.example/help",
		folder: "app",
		source: {
			repository: "https://git.acme.example/rota.git",
			revision: "a".repeat(40),
		},
		requirements: ["Git"],
		settings: [],
		credentials: [],
		generatedSecrets: [],
		data: [{ what: "Shifts", goes: "Stay on this computer." }],
		targets: [
			{
				id: "computer",
				name: "This computer",
				offer: "A page only you can open",
				evidence: { mode: "local", availability: "available" },
			},
		],
		health: [{ target: "computer", path: "/", status: 200 }],
		firstUse: ["Open the page."],
		outputs: [{ name: "Page address", use: "Open it in a browser." }],
		teardown: { removes: ["The page."], keeps: [] },
		notices: [
			{
				subject: "Staff rota",
				license: "MIT",
				url: "https://acme.example/mit",
			},
		],
	});

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;

const open = (member: ConsoleSession) => ({
	organizations: openOrganizations({
		store,
		member,
		newId: () => `${member.tenant}-1`,
		mayAssignProject: async () => true,
	}),
	catalogs: openCatalogs({ store, member, registry }),
});

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-catalogs-"));
	store = createRuntimeLocalEventStore({ dataDir: join(directory, "store") });
	world = await openConsoleWorld(catalogPages(open), {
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

const entry = (path: string, source: string, id: string) =>
	`${path}/entry?${new URLSearchParams({ source, id })}`;

async function staffed(role: "operator" | "viewer" = "viewer") {
	const { organizations, catalogs } = open(ADA);
	const { id } = await organizations.create("Acme <Shipping>");
	await organizations.setMember(id, BO, role);
	await catalogs.propose(id, manifest("racks"));
	const held = () => catalogs.get(id);
	const digest =
		(await held()).entries.find(({ source }) => source === "private")?.digest ??
		"";
	return { id, path: `${LIST}/${id}`, held, digest };
}

const attempts = (path: string, digest: string) =>
	[
		[`${path}/undecided`, { state: "blocked" }],
		[`${path}/entry`, { source: "shared", id: SHARED, state: "blocked" }],
		[
			`${path}/entry`,
			{ source: "private", id: "racks", digest, state: "approved" },
		],
		[`${path}/entries`, { manifest: manifest("more") }],
	] as const;

it.each(["cy", "di"])(
	"shows %s nothing of an organization without them and refuses every change",
	async (person) => {
		const { path, held, digest } = await staffed();
		const before = await held();
		const visitor = await world.signIn(person);
		expect(await (await visitor.get(LIST)).text()).toContain(
			"You belong to no organization yet",
		);
		const _csrf = await visitor.csrf(LIST);
		const answers = [
			await visitor.get(path),
			await visitor.get(entry(path, "private", "racks")),
		];
		for (const [to, fields] of attempts(path, digest))
			answers.push(await visitor.post(to, { _csrf, ...fields }));
		expect(answers.map(({ status }) => status)).toEqual(Array(6).fill(404));
		for (const answer of answers)
			expect(await answer.text()).not.toMatch(/Shipping|racks/u);
		expect(await held()).toEqual(before);
	},
);

it.each([
	["viewer", [403, 403, 403, 403]],
	["operator", [403, 403, 403, 303]],
] as const)("limits a %s to that role", async (role, statuses) => {
	const { path, digest } = await staffed(role);
	const bo = await world.signIn("bo");
	const _csrf = await bo.csrf(LIST);
	const pages = await Promise.all(
		[path, entry(path, "private", "racks")].map(async (to) =>
			(await bo.get(to)).text(),
		),
	);
	expect(pages.join("")).toContain("Runs in our own &lt;racks&gt;.");
	expect(pages.join("")).not.toMatch(/Save rule|Save decision/u);
	expect(pages.join("").includes("Propose entry")).toBe(role === "operator");
	const answers = [];
	for (const [to, fields] of attempts(path, digest))
		answers.push((await bo.post(to, { _csrf, ...fields })).status);
	expect(answers).toEqual(statuses);
});

it("accepts the largest manifest that a browser can send", async () => {
	const { path, held } = await staffed();
	const ada = await world.signIn("ada");
	const text = manifest("large");
	const filler = 20_000 - text.length;
	const content = `${text}${`#${"語".repeat(98)}\n`.repeat(Math.floor(filler / 100))}`;
	const answer = await ada.post(`${path}/entries`, {
		_csrf: await ada.csrf(LIST),
		manifest: content.replaceAll("\n", "\r\n"),
	});
	expect(answer.status).toBe(303);
	expect((await held()).entries).toContainEqual(
		expect.objectContaining({ id: "large", content }),
	);
});

it("lists, decides on and hides an app that shares an ID with a provider", async () => {
	const { id, path, held } = await staffed();
	const ada = await world.signIn("ada");
	const _csrf = await ada.csrf(LIST);
	const added = await ada.post(`${path}/entries`, {
		_csrf,
		kind: "template",
		manifest: listing(),
	});
	const app = `${path}/entry?source=private&id=racks&kind=template`;
	expect([added.status, added.headers.get("location")]).toEqual([303, app]);
	const read = async (to: string) => (await ada.get(to)).text();
	expect(await read(path)).toContain("App. Not verified by HoBo");
	const waiting = await read(app);
	expect(waiting).toContain("Awaiting approval");
	expect(waiting).not.toContain("git clone");
	expect(waiting).toContain("hobo down --cwd");
	const digest =
		(await held()).entries.find(({ kind }) => kind === "template")?.digest ??
		"";
	const decided = await ada.post(`${path}/entry`, {
		_csrf,
		source: "private",
		kind: "template",
		id: "racks",
		digest,
		state: "approved",
	});
	expect([decided.status, decided.headers.get("location")]).toEqual([303, app]);
	const allowed = await read(app);
	expect(allowed).toContain("Allowed");
	expect(allowed).toContain("HoBo has not run or verified this app");
	expect(allowed).toContain("https://git.acme.example/rota.git");
	expect(allowed).toContain("hobo down --cwd");
	expect(await read(entry(path, "private", "racks"))).toContain("Our racks");
	expect(
		(await held()).entries
			.filter(({ source }) => source === "private")
			.map(({ kind, state }) => [kind, state]),
	).toEqual([
		["provider", "proposed"],
		["template", "approved"],
	]);

	const elsewhere = await open({
		tenant: "globex",
		principal: "idp.example/cy",
	}).organizations.create("Globex");
	const cy = await world.signIn("cy");
	for (const to of [LIST, `${LIST}/${elsewhere.id}`])
		expect(await (await cy.get(to)).text()).not.toMatch(/rota|racks/u);
	for (const to of [path, app]) {
		const answer = await cy.get(to);
		expect(answer.status).toBe(404);
		expect(await answer.text()).not.toMatch(/Staff rota|acme\.example/u);
	}
	expect(id).not.toBe(elsewhere.id);
});

it("accepts the largest app listing that a browser can send", async () => {
	const { path, held } = await staffed();
	const ada = await world.signIn("ada");
	const text = listing();
	const answer = await ada.post(`${path}/entries`, {
		_csrf: await ada.csrf(LIST),
		kind: "template",
		manifest: `${text}${"\r\n".repeat(20_000 - text.length)}`,
	});
	expect(answer.status).toBe(303);
	expect((await held()).entries).toContainEqual(
		expect.objectContaining({ kind: "template", content: text }),
	);
});

it("names the field of a refused app listing and never repeats a secret", async () => {
	const { path } = await staffed();
	const ada = await world.signIn("ada");
	const answer = await ada.post(`${path}/entries`, {
		_csrf: await ada.csrf(LIST),
		kind: "template",
		manifest: listing("password=hunter2"),
	});
	const page = await answer.text();
	expect(answer.status).toBe(400);
	expect(page).toContain("not a valid app listing. /outcome");
	expect(page).not.toContain("hunter2");
});

it("sends a visitor without a session to sign in", async () => {
	const { path } = await staffed();
	const answer = await fetch(`${world.origin}${path}`, { redirect: "manual" });
	expect(await answer.text()).not.toMatch(/Shipping|racks/u);
	expect(answer.status).not.toBe(200);
});

it("explains a change it refuses", async () => {
	const { id, path, digest } = await staffed();
	await open(ADA).catalogs.propose(id, manifest("racks", "Changed."));
	const ada = await world.signIn("ada");
	const _csrf = await ada.csrf(LIST);
	const refused = async (to: string, fields: Record<string, string>) => {
		const answer = await ada.post(to, { _csrf, ...fields });
		const page = await answer.text();
		return [answer.status, /class="alert"[^>]*>([^<]+)/u.exec(page)?.[1]];
	};
	const own = { source: "private", id: "racks", digest };
	const shared = { source: "shared", id: SHARED };
	expect(await refused(`${path}/entry`, { ...own, state: "approved" })).toEqual(
		[409, expect.stringContaining("changed after you opened it")],
	);
	for (const fields of [
		{ ...shared, state: "retired" },
		{ ...shared, state: "blocked", reason: "x".repeat(241) },
	])
		expect(await refused(`${path}/entry`, fields)).toEqual([
			400,
			expect.stringContaining("not valid"),
		]);
	expect(
		await refused(`${path}/entry`, { ...shared, id: "no", state: "blocked" }),
	).toEqual([404, expect.stringContaining("no such provider")]);
	expect(await refused(`${path}/entries`, { manifest: "nonsense" })).toEqual([
		400,
		expect.stringContaining("not a valid provider manifest"),
	]);
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"governs a catalog by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		const { id } = await open(ADA).organizations.create("Acme");
		const context = await browser.newContext({
			viewport: { width, height },
			colorScheme,
		});
		const page = await context.newPage();
		const problems: string[] = [];
		page.on("console", (message) => {
			if (message.type() === "error") problems.push(message.text());
		});
		const heading = (name: string) =>
			page.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
		const follow = async (name: string) => {
			await tabTo(page, name);
			await page.keyboard.press("Enter");
		};
		const decide = async (state: string, reason: string) => {
			await page.getByLabel("Decision").focus();
			await page.keyboard.type(state);
			await page.keyboard.press("Tab");
			await page.keyboard.type(reason);
			await page.keyboard.press("Enter");
			await page.getByText(`: ${reason}`).waitFor();
		};
		await page.goto(`${world.origin}${LIST}`);
		await follow("Continue with example");
		await heading("Catalogs");
		await follow("Acme");
		await heading("Catalog of Acme");
		await inspect(page, width);
		await follow(SHARED);
		await heading(SHARED);
		await decide("Not allowed", "No contract");
		await inspect(page, width);
		await follow("Catalog of Acme");
		await heading("Catalog of Acme");
		await page.getByLabel("Manifest or listing").focus();
		await page.keyboard.insertText(manifest("racks"));
		await follow("Propose entry");
		await heading("Our racks");
		await page.getByText("Awaiting approval").waitFor();
		await inspect(page, width);
		await follow("Save decision");
		await page.getByText("Awaiting approval").waitFor();
		await decide("Allowed", "Reviewed");
		await follow("Catalog of Acme");
		await heading("Catalog of Acme");
		await inspect(page, width);
		expect(problems).toEqual([]);
		expect((await open(ADA).catalogs.get(id)).entries).toMatchObject([
			{ id: SHARED, state: "blocked", reason: "No contract" },
			{ id: "racks", state: "approved", reason: "Reviewed" },
		]);
		await context.close();
	},
	60_000,
);

it("says when a capability review still stops an allowed provider", async () => {
	const { id } = await open({
		tenant: "acme",
		principal: "idp.example/ada",
	}).organizations.create("Acme");
	const ada = await world.signIn("ada");
	const page = async () => (await ada.get(`/console/catalogs/${id}`)).text();
	expect(await page()).not.toContain("The capability review does not allow");
	const definitions = registry.definitions;
	onTestFinished(() => {
		registry.definitions = definitions;
	});
	registry.definitions = () =>
		definitions().map((definition) => ({
			...definition,
			registeredVersion: `sha256:${"0".repeat(64)}`,
		}));
	expect(await page()).toContain("The capability review does not allow");
});
