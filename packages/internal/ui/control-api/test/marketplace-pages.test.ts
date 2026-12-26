import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { openMarketplace } from "@hobo/registry/marketplace";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { marketplacePages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";
import { openSignedRegistry } from "./support/signed-registry.js";

const LIST = "/console/marketplace";
const NOW = 1_800_000_000_000;
const entry = (name: string, publisher = "acme") =>
	`${LIST}/${publisher}/${name}/1.0.0`;

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let registry: Awaited<ReturnType<typeof openSignedRegistry>>;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;

const organizationsOf = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => false,
	});

beforeAll(async () => {
	browser = await openBrowser();
	directory = await mkdtemp(join(tmpdir(), "hobo-marketplace-"));
	store = createRuntimeLocalEventStore({ dataDir: join(directory, "store") });
	const { id } = await organizationsOf({
		tenant: "acme",
		principal: "idp.example/ada",
	}).create("Initech");
	registry = await openSignedRegistry(NOW, id, [
		{ publisher: "acme", name: "kv-cache", description: "Fast <keys>." },
		{
			publisher: "acme",
			name: "work-queue",
			description: "Jobs in order.",
			port: "hobo:queue",
			reviews: { conformance: -3 },
		},
		{
			publisher: "acme",
			name: "tampered",
			description: "Swapped contents.",
			signed: "Original contents.",
		},
		{
			publisher: "acme",
			name: "leaky",
			description: "Old cache.",
			lifecycle: { state: "yanked", reason: "It leaks keys." },
		},
		{ publisher: "initech", name: "payroll", description: "Internal only." },
	]);
	world = await openConsoleWorld(
		marketplacePages(async (session) =>
			openMarketplace({
				listings: registry.listings,
				trust: registry.trust,
				now: () => NOW,
				viewer: {
					tenant: session.tenant,
					organizations: (await organizationsOf(session).list()).map(
						({ id: held }) => held,
					),
				},
			}),
		),
		{ ada: ["acme"], bo: ["acme"], cy: ["globex"] },
	);
}, 60_000);
afterAll(async () => {
	await browser?.close();
	await world?.close();
	registry?.close();
	store?.close();
	await rm(directory, { recursive: true, force: true });
});

const text = (page: string) =>
	page
		.replaceAll(/<style>.*?<\/style>/gsu, "")
		.replaceAll(/<[^>]+>/gu, " ")
		.replaceAll(/\s+/gu, " ");

it("needs a sign-in for every page", async () => {
	for (const path of [LIST, entry("kv-cache")]) {
		const answer = await world.visit(path);
		expect([answer.status, answer.headers.get("location")]).toEqual([
			303,
			"/console/sign-in",
		]);
	}
});

it("shows a private entry to its organization and to nobody else", async () => {
	const seenBy = async (person: string) => {
		const { get } = await world.signIn(person);
		const list = await (await get(LIST)).text();
		const found = await (await get(`${LIST}?name=payroll`)).text();
		const opened = await get(entry("payroll", "initech"));
		const missing = await get(entry("nothing", "initech"));
		const page = await opened.text();
		return {
			listed: list.includes("payroll"),
			found: found.includes("Internal only."),
			status: opened.status,
			sameAsMissing: page === (await missing.text()),
		};
	};
	const hidden = {
		listed: false,
		found: false,
		status: 404,
		sameAsMissing: true,
	};
	expect([await seenBy("ada"), await seenBy("bo"), await seenBy("cy")]).toEqual(
		[
			{ listed: true, found: true, status: 200, sameAsMissing: false },
			hidden,
			hidden,
		],
	);
});

it("refuses an entry that does not match its signature and hides its contents", async () => {
	const { get } = await world.signIn("bo");
	const pages = await Promise.all([get(LIST), get(entry("tampered"))]);
	const [list = "", shown = ""] = await Promise.all(
		pages.map((page) => page.text()),
	);
	expect(text(shown)).toContain(
		"attested digest does not match the canonical manifest digest",
	);
	expect(text(list)).toContain(
		"tampered 1.0.0 listed under Acme Tools, not confirmed as theirs · Refused",
	);
	expect(list + shown).not.toContain("Swapped contents.");
	expect(shown).not.toMatch(/verified|published by/iu);
});

it("shows missing and expired evidence as such", async () => {
	const { get } = await world.signIn("bo");
	const page = text(await (await get(entry("work-queue"))).text());
	expect(page).toContain(
		"Preview only. Do not install this, for these reasons: The conformance has expired. The security review is missing.",
	);
	expect(page).toContain(
		"Conformance Expired on January 12, 2027 (UTC) . It came from HoBo Lab.",
	);
	expect(page).toContain("Security review Missing .");
});

it("gives the registry's reason for a withdrawn entry", async () => {
	const { get } = await world.signIn("bo");
	expect(text(await (await get(entry("leaky"))).text())).toContain(
		"The registry withdrew it for this reason: It leaks keys.",
	);
});

it("says when the registry cannot be read", async () => {
	const { get } = await world.signIn("bo");
	registry.state.online = false;
	const answers = await Promise.all([get(LIST), get(entry("kv-cache"))]);
	registry.state.online = true;
	expect(answers.map(({ status }) => status)).toEqual([503, 503]);
	expect(await answers[0]?.text()).toContain(
		"The marketplace cannot be read right now.",
	);
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"finds and reads an entry by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		world.state.person = "bo";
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
		await page.goto(`${world.origin}${LIST}`);
		await follow("Continue with example");
		await heading("Marketplace");
		await page.getByText("4 entries", { exact: true }).waitFor();
		await inspect(page, width);
		await tabTo(page, "Capability");
		await page.keyboard.type("hobo:queue");
		await page.keyboard.press("Enter");
		await page.getByText("1 entry found").waitFor();
		await follow("work-queue 1.0.0");
		await heading("work-queue");
		await inspect(page, width);
		await follow("All entries");
		await heading("Marketplace");
		await follow("tampered 1.0.0");
		await heading("tampered");
		await inspect(page, width);
		await follow("All entries");
		await heading("Marketplace");
		await tabTo(page, "Name");
		await page.keyboard.type("kv");
		await page.keyboard.press("Enter");
		await page.getByText("1 entry found").waitFor();
		await follow("kv-cache 1.0.0");
		await heading("kv-cache");
		await page
			.getByText(
				"Version 1.0.0, published by Acme Tools, independent publisher",
			)
			.waitFor();
		await page.getByText("Evidence complete.").waitFor();
		expect(
			await page
				.getByRole("region", { name: "Evidence" })
				.getByText("Verified", { exact: true })
				.count(),
		).toBe(4);
		await page.getByText("Fast <keys>.").waitFor();
		await inspect(page, width);
		expect(problems).toEqual([]);
		await context.close();
	},
	60_000,
);
