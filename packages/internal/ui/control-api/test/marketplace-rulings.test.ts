import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createRegistryFromProviders,
	type PlannerRegistry,
} from "@hobo/control-plane";
import { openCatalogs } from "@hobo/control-plane/catalogs";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { openMarketplace } from "@hobo/registry/marketplace";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { marketplacePages } from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";
import { openSignedRegistry } from "./support/signed-registry.js";

const NOW = 1_800_000_000_000;
const ADA = { tenant: "acme", principal: "idp.example/ada" };
const PROVIDER = "cloudflare";
const ENTRY = "/console/marketplace/acme/kv-cache/1.0.0";

const offering = (...ids: string[]): PlannerRegistry =>
	createRegistryFromProviders(
		ids.map((id) => ({
			id,
			regions: ["eu"],
			capabilities: [
				{
					port: "kv",
					satisfies: () => ({ kind: "full" }),
					estimateCost: () => ({ sku: "kv", unit: "hour", marginalPrice: "0" }),
				},
			],
			capabilityManifest: () => ({
				providerId: id,
				published: {},
				capabilities: { capabilities: [{ port: "kv", features: [] }] },
				cost: { facts: [] },
			}),
		})),
	);

let directory: string;
let store: RuntimeLocalEventStore;
let registry: Awaited<ReturnType<typeof openSignedRegistry>>;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;
const ids = new Map<string, string>();
const state = {
	offered: offering(PROVIDER),
	unreadable: "",
	listed: true,
	problems: [] as string[],
};

const organizationsOf = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => false,
	});
const catalogsOf = (member: ConsoleSession) =>
	openCatalogs({ store, member, registry: state.offered });

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-rulings-"));
	store = createRuntimeLocalEventStore({ dataDir: join(directory, "store") });
	for (const name of ["Initech", "Umbrella", "Hooli"])
		ids.set(name, (await organizationsOf(ADA).create(name)).id);
	const id = (name: string) => ids.get(name) ?? "";
	await organizationsOf(ADA).setMember(
		id("Umbrella"),
		"idp.example/bo",
		"viewer",
	);
	const catalogs = catalogsOf(ADA);
	await catalogs.decideShared(id("Initech"), PROVIDER, "blocked", "No <deal>");
	await catalogs.decideShared(id("Umbrella"), PROVIDER, "approved", "");
	registry = await openSignedRegistry(NOW, id("Initech"), [
		{ publisher: "acme", name: "kv-cache", description: "Fast keys." },
		{
			publisher: "acme",
			name: "tampered",
			description: "Swapped contents.",
			signed: "Original contents.",
		},
	]);
	world = await openConsoleWorld(
		marketplacePages(
			async (session) =>
				openMarketplace({
					listings: registry.listings,
					trust: registry.trust,
					now: () => NOW,
					viewer: { tenant: session.tenant, organizations: [] },
				}),
			{
				open: (session) => ({
					organizations: {
						list: async () => {
							if (!state.listed) throw new Error("no journal");
							return organizationsOf(session).list();
						},
					},
					catalogs: {
						rule: async (organization, provider) => {
							if (organization === state.unreadable)
								throw new Error("altered journal");
							return catalogsOf(session).rule(organization, provider);
						},
					},
				}),
				report: ({ message }) => state.problems.push(message),
			},
		),
		{ ada: ["acme"], bo: ["acme"], dana: ["acme"], cy: ["globex"] },
	);
}, 60_000);
beforeEach(() => {
	Object.assign(state, {
		offered: offering(PROVIDER),
		unreadable: "",
		listed: true,
		problems: [],
	});
});
afterAll(async () => {
	await world?.close();
	registry?.close();
	store?.close();
	await rm(directory, { recursive: true, force: true });
});

const textOf = async (person: string, path = ENTRY) => {
	const { get } = await world.signIn(person);
	return (await (await get(path)).text())
		.replaceAll(/<style>.*?<\/style>/gsu, "")
		.replaceAll(/<[^>]+>/gu, " ")
		.replaceAll(/\s+/gu, " ");
};

const REFUSED =
	"Initech Provider not allowed. Initech does not allow cloudflare: No &lt;deal&gt;.";
const ALLOWED = "Umbrella Provider allowed. Umbrella allows cloudflare.";

it("gives each organization's decision and reason beside the evidence", async () => {
	const page = await textOf("ada");
	expect(page).toContain("Evidence complete.");
	expect(page).toContain(
		"Your organizations have not decided on this entry itself.",
	);
	expect(page).toContain(REFUSED);
	expect(page).toContain(ALLOWED);
	expect(page).toContain(
		"Hooli Provider not decided. Hooli has not decided on cloudflare, and it allows undecided providers.",
	);
});

it("limits a deprecated provider to where it is already in use", async () => {
	const id = ids.get("Hooli") ?? "";
	await catalogsOf(ADA).decideShared(id, PROVIDER, "deprecated", "Leaving");
	expect(await textOf("ada")).toContain(
		"Hooli Provider not allowed. Hooli allows cloudflare only where it is already in use: Leaving.",
	);
});

it("shows a member only their own organizations", async () => {
	const page = await textOf("bo");
	expect(page).toContain(ALLOWED);
	expect(page).not.toMatch(/Initech|Hooli/u);
	const outside = await textOf("cy");
	expect(outside).toContain("You belong to no organization");
	expect(outside).not.toMatch(/Initech|Hooli|Umbrella/u);
});

it("keeps rulings distinct when a member belongs to two organizations with the same name", async () => {
	const secondOwner = { tenant: "acme", principal: "idp.example/other" };
	const first = ids.get("Initech") ?? "";
	const other = organizationsOf(secondOwner);
	const second = (await other.create("Initech")).id;
	const viewer = "idp.example/dana";
	await organizationsOf(ADA).setMember(first, viewer, "viewer");
	await other.setMember(second, viewer, "viewer");
	await catalogsOf(secondOwner).decideShared(second, PROVIDER, "approved", "");
	const page = await textOf("dana");
	expect(page).toContain(`Initech (${first}) Provider not allowed.`);
	expect(page).toContain(`Initech (${second}) Provider allowed.`);
	state.unreadable = second;
	expect(await textOf("dana")).toContain(
		`Initech (${second}) Could not be read.`,
	);
	expect(await textOf("ada")).not.toContain(second);
});

it("never shows an unreadable decision as allowed", async () => {
	state.unreadable = ids.get("Umbrella") ?? "";
	const one = await textOf("ada");
	expect(one).toContain("Umbrella Could not be read. Do not treat this");
	expect(one).not.toContain(ALLOWED);
	expect(one).toContain(REFUSED);
	state.listed = false;
	const all = await textOf("ada");
	expect(all).toContain("Your organizations' decisions could not be read.");
	expect(all).not.toMatch(/Provider allowed|belong to no organization/u);
	expect(state.problems).toHaveLength(2);
});

it("does not guess about a provider that the console does not know", async () => {
	state.offered = offering("Cloudflare", "@hobo/cloudflare");
	const page = await textOf("ada");
	expect(page).toContain(
		"Umbrella No answer. This console cannot tell whether Umbrella allows cloudflare. Do not treat this as allowed.",
	);
	expect(page).not.toMatch(/Provider (?:not )?allowed/u);
});

it("asks nothing about the unconfirmed provider of a refused entry", async () => {
	const page = await textOf("ada", "/console/marketplace/acme/tampered/1.0.0");
	expect(page).toContain("Refused.");
	expect(page).not.toMatch(/Initech|cloudflare/u);
});

it("fits a narrow screen and stays accessible", async () => {
	const browser = await openBrowser();
	try {
		world.state.person = "ada";
		const context = await browser.newContext({
			viewport: { width: 320, height: 640 },
			colorScheme: "dark",
		});
		const page = await context.newPage();
		await page.goto(`${world.origin}${ENTRY}`);
		await page.getByRole("link", { name: "Continue with example" }).click();
		await page.goto(`${world.origin}${ENTRY}`);
		const region = page.getByRole("region", { name: "Your organizations" });
		expect(await region.getByRole("listitem").count()).toBe(3);
		await region.getByText("No <deal>").waitFor();
		await inspect(page, 320);
	} finally {
		await browser.close();
	}
}, 60_000);
