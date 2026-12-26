import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { openTenantEstate } from "@hobo/control-plane/tenant-estate";
import { TenantLifecycleError } from "@hobo/control-plane/tenant-lifecycle";
import {
	createRuntimeLocalEventStore,
	type RuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { Browser } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
	type AdminPagesOptions,
	adminPages,
	organizationPages,
} from "../src/console-pages/index.js";
import type { ConsoleSession } from "../src/index.js";
import { inspect, openBrowser, tabTo } from "./support/console-browser.js";
import { openConsoleWorld } from "./support/console-world.js";

const ADMIN = "/console/admin";
const OPERATOR = "yard-operators";
const HOUR = 3_600_000;
const WRITTEN = Date.parse("2026-06-26T00:00:00.000Z");
const LONG = `team/${"warehouse".repeat(8)}`;
const tenantPage = (tenant: string) =>
	`${ADMIN}/tenant?${new URLSearchParams({ id: tenant })}`;

let browser: Browser;
let directory: string;
let store: RuntimeLocalEventStore;
let world: Awaited<ReturnType<typeof openConsoleWorld>>;
const reported: string[] = [];
const erased = new Set<string>();
const faults = { journal: false, keys: false, tenant: "", aheadMs: 0 };
type ReadUsage = NonNullable<AdminPagesOptions["usage"]>;
const noUsage: ReadUsage = async () => undefined;
const usage = { read: noUsage };

const organizations = (member: ConsoleSession) =>
	openOrganizations({
		store,
		member,
		newId: randomUUID,
		mayAssignProject: async () => true,
	});

async function record(tenant: string, id: string, ...types: string[]) {
	await store.append(
		`deployment:${id}`,
		types.map((type) => ({
			type,
			data: {
				deploymentId: id,
				resourceId: "web",
				reason: "refused",
				planHash: "p",
				plan: { resources: [{ name: "web" }] },
			},
		})),
		{ expectedSeq: 0, tenant, actor: { kind: "system", id: "yard" } },
	);
}

beforeAll(async () => {
	browser = await openBrowser();
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	Object.assign(faults, {
		journal: false,
		keys: false,
		tenant: "",
		aheadMs: 0,
	});
	usage.read = noUsage;
	reported.length = 0;
	erased.clear();
	directory = await mkdtemp(join(tmpdir(), "hobo-admin-"));
	store = createRuntimeLocalEventStore({
		dataDir: join(directory, "store"),
		clock: { now: () => new Date(WRITTEN).toISOString() },
	});
	const estate = openTenantEstate({
		journal: {
			readAll(page) {
				if (faults.journal) throw new Error("the journal is away");
				return store.readAll(page);
			},
		},
		store: {
			async *read(stream, from) {
				for await (const event of store.read(stream, from)) {
					if (event.tenant === faults.tenant)
						throw new TenantLifecycleError("key-missing", "gone");
					yield event;
				}
			},
		},
		keys: {
			async *closures() {
				if (faults.keys) throw new Error("the key store is away");
				yield { tenant: "initech", closedAt: "2026-12-01T09:30:00.000Z" };
			},
			async *tombstones() {
				for (const tenant of erased)
					yield {
						tenant,
						statement: "erased",
						shreddedAt: new Date(WRITTEN + HOUR).toISOString(),
					};
			},
		},
		operatorTenant: OPERATOR,
		now: () => WRITTEN + faults.aheadMs,
	});
	world = await openConsoleWorld(
		[
			...organizationPages(organizations),
			...adminPages({
				operatorTenant: OPERATOR,
				estate,
				usage: (tenant) => usage.read(tenant),
				usageTimeoutMs: 200,
				report: ({ message }) => reported.push(message),
			}),
		],
		{ ada: ["acme"], olu: [OPERATOR] },
	);
	await record(
		"acme",
		"shop",
		"deployment.Planned",
		"resource.Provisioned",
		"deployment.Deployed",
	);
	await record("globex", "blog", "deployment.Planned", "resource.Failed");
	await record(LONG, "stock", "deployment.Planned");
});
afterEach(async () => {
	await world.close();
	store.close();
	await rm(directory, { recursive: true, force: true });
});

it("refuses a tenant's own organization owner and a signed-out visitor", async () => {
	await organizations({
		tenant: "acme",
		principal: "idp.example/ada",
	}).create("Acme");
	const ada = await world.signIn("ada");
	const _csrf = await ada.csrf("/console/organizations");
	const home = await (await ada.get("/console/organizations")).text();
	expect(home).toContain("Acme");
	expect(home).not.toContain(`href="${ADMIN}"`);
	const refused = [
		await ada.get(ADMIN),
		await ada.get(tenantPage("acme")),
		await ada.get(tenantPage("globex")),
		await ada.post(ADMIN, { _csrf }),
	];
	expect(refused.map(({ status }) => status)).toEqual([404, 404, 404, 404]);
	for (const answer of refused)
		expect(await answer.text()).not.toMatch(/globex|blog/u);
	for (const path of [ADMIN, tenantPage("acme")]) {
		const answer = await world.visit(path);
		expect(answer.status).toBe(303);
		expect(answer.headers.get("location")).toContain("/console/sign-in");
	}
});

it("ends operator access as soon as the directory does", async () => {
	const olu = await world.signIn("olu");
	const page = await (await olu.get(ADMIN)).text();
	expect(page).toContain(`href="${ADMIN}"`);
	expect(page).toContain("globex");
	world.state.tenants = { olu: ["acme"] };
	const answer = await olu.get(ADMIN);
	expect(answer.status).not.toBe(200);
	expect(await answer.text()).not.toContain("globex");
});

it("never presents missing or old records as healthy", async () => {
	const olu = await world.signIn("olu");
	const read = async (path: string) => {
		const answer = await olu.get(path);
		return [answer.status, await answer.text()] as const;
	};
	faults.journal = true;
	const [status, nothing] = await read(ADMIN);
	expect(status).toBe(503);
	expect(nothing).toContain("the state of every tenant is unknown");
	expect(nothing).not.toContain('data-slot="widget-value"');

	faults.journal = false;
	faults.tenant = "acme";
	const [, unread] = await read(tenantPage("acme"));
	expect(unread).toContain("<p>Unknown</p>");
	expect(unread).toContain("its records cannot be read");
	expect(unread).not.toContain("Recorded as planned");

	faults.tenant = "";
	expect((await read(tenantPage("acme")))[1]).toContain("Recorded as planned");
	faults.journal = true;
	for (const path of [ADMIN, tenantPage("acme")])
		expect((await read(path))[1]).toMatch(
			/role="alert">These records could not be refreshed/u,
		);
	const [, stale] = await read(`${ADMIN}?find=nobody`);
	expect(stale).toContain("No matching tenant in the available records.");
	expect(figuresOf(stale)[0]).toBe("–");
	const [missing, message] = await read(tenantPage("nobody"));
	expect(missing).toBe(503);
	expect(message).toContain("could not be refreshed");

	faults.journal = false;
	faults.aheadMs = 2 * HOUR;
	expect((await read(tenantPage(LONG)))[1]).toContain(
		"<strong>No progress for over an hour</strong>",
	);
	expect((await read(tenantPage("initech")))[1]).toContain("Closed <time");
	expect((await read(tenantPage("nobody")))[0]).toBe(404);
});

const figuresOf = (page: string) =>
	[...page.matchAll(/data-slot="widget-value">([^<]*)</gu)].map(
		([, value]) => value,
	);

it("never shows withheld records as empty ones", async () => {
	faults.keys = true;
	const olu = await world.signIn("olu");
	const all = await (await olu.get(ADMIN)).text();
	expect(all).toContain("<strong>deployments unknown</strong>");
	expect(all).not.toContain("0 deployments");
	expect(figuresOf(all)).toEqual(["–", "–", "–", "–"]);
	const one = await (await olu.get(tenantPage("acme"))).text();
	expect(one).toContain("Open or closed: unknown");
	expect(one).toContain("usage is unknown");
	expect(one).toContain("The deployments of this tenant could not be read.");
	expect(one).toContain("The organizations of this tenant could not be read.");
	expect(one).not.toContain("No deployments are recorded");
	expect(figuresOf(one)).toEqual(["–", "–", "–", "–"]);
	faults.keys = false;
	expect(await (await olu.get(tenantPage("acme"))).text()).toContain(
		"Recorded as planned",
	);
});

it("says that the list may be incomplete while closures cannot be read", async () => {
	const partial = "this list may be incomplete";
	const olu = await world.signIn("olu");
	const read = async (path: string) => {
		const answer = await olu.get(path);
		return [answer.status, await answer.text()] as const;
	};
	const initech = [`${ADMIN}?find=initech`, tenantPage("initech")] as const;
	faults.keys = true;
	const [, all] = await read(ADMIN);
	expect(all).toContain("globex");
	expect(all).not.toContain("initech");
	expect(all).toContain(partial);
	expect(all).toContain("3 tenants in the available records");
	const [, search] = await read(initech[0]);
	expect(search).toContain(partial);
	expect(search).toContain("No matching tenant in the available records.");
	expect(search).not.toContain("No tenant matches.");
	const [status, detail] = await read(initech[1]);
	expect(status).toBe(503);
	expect(detail).not.toContain("There is no tenant with that name");

	faults.keys = false;
	for (const path of [ADMIN, initech[0]]) {
		const [, whole] = await read(path);
		expect(whole).toContain("initech");
		expect(whole).not.toContain(partial);
	}
	expect(figuresOf((await read(ADMIN))[1])[0]).toBe("4");
	expect((await read(initech[1]))[0]).toBe(200);
	expect((await read(`${ADMIN}?find=nobody`))[1]).toContain(
		"No tenant matches.",
	);
	expect((await read(tenantPage("nobody")))[0]).toBe(404);
});

const units = (usedUnits: number) => ({
	resources: [{ kind: "requests", maxUnits: 10, usedUnits }],
});
it.each<[string, ReadUsage, string, string[]?]>([
	["no", async () => undefined, "No limits are recorded"],
	["free", async () => units(4), "requests: 4 of 10</li>"],
	["used", async () => units(10), "<strong>Limit reached</strong>"],
	["broken", () => Promise.reject(new Error("x")), "usage is unknown", ["x"]],
	[
		"slow",
		() => new Promise(() => {}),
		"usage is unknown",
		["The limits of a tenant took too long to read"],
	],
])(
	"shows %s limits for what they are",
	async (_name, read, text, errors = []) => {
		usage.read = read;
		const olu = await world.signIn("olu");
		expect(await (await olu.get(tenantPage("acme"))).text()).toContain(text);
		expect(reported).toEqual(errors);
	},
);

it("drops tenant details when erasure happens while limits are being read", async () => {
	const started = Promise.withResolvers<string>();
	const resume = Promise.withResolvers<ReturnType<typeof units>>();
	const requests: string[] = [];
	usage.read = (tenant) => {
		requests.push(tenant);
		started.resolve(tenant);
		return resume.promise;
	};
	const olu = await world.signIn("olu");
	const pending = olu.get(tenantPage("acme"));
	expect(await started.promise).toBe("acme");
	erased.add("acme");
	faults.aheadMs = HOUR;
	resume.resolve(units(7));
	const response = await pending;
	expect(response.status).toBe(200);
	const detail = await response.text();
	expect(detail).toContain("Erased <time");
	expect(detail).not.toContain("shop");
	expect(detail).not.toContain("requests: 7 of 10");
	expect(figuresOf(detail)).toEqual([]);
	const again = await olu.get(tenantPage("acme"));
	expect(await again.text()).toContain("Erased <time");
	expect(requests).toEqual(["acme"]);
});

it("refuses to open without a tenant for the operators", () => {
	expect(() =>
		adminPages({
			operatorTenant: "",
			estate: { read: async () => ({ state: "unavailable" }) },
			report: () => {},
		}),
	).toThrow("tenant of the operators");
});

it("counts an application once however often it was released", async () => {
	for (const generation of ["g1", "g2", "g3"])
		await store.append(
			`release:shop:${generation}`,
			[{ type: "deployment.Planned", data: { deploymentId: "shop" } }],
			{
				expectedSeq: 0,
				tenant: "umbrella",
				actor: { kind: "system", id: "yard" },
			},
		);
	const olu = await world.signIn("olu");
	const row = await (await olu.get(`${ADMIN}?find=umbrella`)).text();
	expect(row).toContain("1 deployment ·");
	const detail = await (await olu.get(tenantPage("umbrella"))).text();
	expect(detail).toContain("shop, release g3");
});

it("puts problems first and pages through many tenants", async () => {
	for (let index = 0; index < 60; index++)
		await record(`bulk-${index}`, `bulk-${index}`, "deployment.Planned");
	const olu = await world.signIn("olu");
	const rows = async (query: string) =>
		[
			...(await (await olu.get(`${ADMIN}${query}`)).text()).matchAll(
				/<h3><a href="[^"]+">([^<]+)</gu,
			),
		].map(([, name]) => name);
	const first = await rows("");
	expect(first).toHaveLength(50);
	expect(first[0]).toBe("globex");
	expect(new Set([...first, ...(await rows("?page=2"))]).size).toBe(64);
	expect(await rows("?find=GLOBEX&page=9")).toEqual(["globex"]);
	expect(await rows("?find=bulk&page=2")).toHaveLength(10);
});

it.each([
	["desktop", 1280, 900, "light"],
	["phone", 320, 640, "dark"],
] as const)(
	"finds a troubled tenant by keyboard on a %s",
	async (_device, width, height, colorScheme) => {
		usage.read = async () => units(10);
		world.state.person = "olu";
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
		await page.goto(`${world.origin}${ADMIN}`);
		await tabTo(page, "Continue with example");
		await page.keyboard.press("Enter");
		await heading("Organizations");
		await tabTo(page, "Admin");
		await page.keyboard.press("Enter");
		await heading("Admin");
		await inspect(page, width);
		await tabTo(page, "Find a tenant");
		await page.keyboard.type("glob");
		await page.keyboard.press("Enter");
		await page.waitForURL(/find=glob/u);
		await tabTo(page, "globex");
		await page.keyboard.press("Enter");
		await heading("globex");
		await page.getByText("Needs attention", { exact: true }).waitFor();
		await inspect(page, width);
		await tabTo(page, "All tenants");
		await page.keyboard.press("Enter");
		await heading("Admin");
		await page.goto(`${world.origin}${tenantPage(LONG)}`);
		await heading(LONG);
		await inspect(page, width);
		faults.journal = true;
		await page.reload();
		await page.getByRole("alert").waitFor();
		await inspect(page, width);
		Object.assign(faults, { journal: false, keys: true });
		await page.goto(`${world.origin}${ADMIN}`);
		await page.getByText("this list may be incomplete").waitFor();
		await inspect(page, width);
		expect(problems).toEqual([]);
		await context.close();
	},
	60_000,
);
