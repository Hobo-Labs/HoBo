import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import axe from "axe-core";
import { type Browser, chromium, type Page } from "playwright";
import {
	afterAll,
	afterEach,
	assert,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import {
	openApplicationWorld,
	ownerStates,
} from "./support/application-world.js";

declare global {
	interface Window {
		axe: typeof axe;
	}
}

const publicHost = "console.example.org";
let browser: Browser;
let world: Awaited<ReturnType<typeof openApplicationWorld>>;
beforeAll(async () => {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	const args = [`--host-resolver-rules=MAP ${publicHost} 127.0.0.1`];
	browser = await chromium.launch(
		executablePath ? { args, executablePath } : { args },
	);
}, 60_000);
afterAll(() => browser?.close());
beforeEach(async () => {
	world = await openApplicationWorld();
});
afterEach(() => world.close());

async function open(width: number, height: number) {
	const context = await browser.newContext({ viewport: { width, height } });
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	return page;
}
const observed = (page: Page) =>
	page.getByText(/^Result · (observed|diagnosed)$/u).waitFor();
const text = (page: Page, id: string) => page.locator(`#${id}`).textContent();

async function tabTo(page: Page, id: string) {
	for (let step = 0; step < 60; step++) {
		if (await page.evaluate((id) => document.activeElement?.id === id, id))
			return;
		await page.keyboard.press("Tab");
	}
	throw new Error(`Keyboard focus never reached ${id}`);
}
async function press(page: Page, id: string) {
	await tabTo(page, id);
	await page.keyboard.press("Enter");
}

describe.each([
	["desktop", 1280, 900],
	["phone", 390, 844],
] as const)("%s", (_, width, height) => {
	it("renders every owner state and never runs a change on refresh", async () => {
		const page = await open(width, height);
		await page.goto(world.url);
		for (const { application, condition, label, next, opens } of ownerStates) {
			world.state.application = application;
			world.state.condition = condition ?? "healthy";
			await page.getByRole("button", { name: "Refresh status" }).click();
			await observed(page);
			expect(await text(page, "health")).toBe(label);
			expect(await text(page, "next")).toMatch(next);
			expect(await page.locator("#open").isVisible()).toBe(opens);
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(width);
		}
		expect(await text(page, "charges")).toContain("USD 4.50 a month");
		expect(await text(page, "charges")).toContain(
			"Unknown. Check with the provider.",
		);
		expect(await page.locator("#context").isVisible()).toBe(false);
		await page.locator("#advanced > summary").click();
		await page.evaluate(axe.source);
		const { violations } = await page.evaluate(() => window.axe.run());
		expect(violations.map(({ id }) => id)).toEqual([]);
		expect(world.executed).toEqual([]);
	}, 60_000);
});

describe.each([
	["desktop", 1280, 900],
	["phone", 390, 844],
] as const)("deleting on a %s", (_, width, height) => {
	it("lists what goes and stays, keeps an unconfirmed deletion pending and finishes it", async () => {
		world.state.held = "volume app_data";
		const page = await open(width, height);
		await page.goto(world.url);
		await observed(page);
		const plan = async () => {
			await press(page, "cleanup");
			await page.keyboard.press("Enter");
			await page.getByText("Result · proposed", { exact: true }).waitFor();
		};
		const run = async (result: string) => {
			await press(page, "approve");
			await page.getByText("Result · approved", { exact: true }).waitFor();
			expect(await text(page, "removal")).toContain("To be deleted");
			await press(page, "execute");
			await page.getByText(`Result · ${result}`, { exact: true }).waitFor();
		};
		await plan();
		await press(page, "approve");
		await page.getByText("Result · approved", { exact: true }).waitFor();
		await press(page, "cancel");
		await page.getByText("Result · cancelled", { exact: true }).waitFor();
		expect(await page.locator("#removal").isVisible()).toBe(false);
		await plan();
		expect(await text(page, "phase")).toContain("pause the deployment instead");
		const listed = await text(page, "removal");
		for (const expected of [
			"volume app_data",
			"volume app_uploads",
			"7 encrypted backups",
			"You, on this computer",
			"None. They stay until you delete them.",
		])
			expect(listed).toContain(expected);
		expect(await text(page, "review")).toContain(
			"does not erase earlier provider events",
		);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth),
		).toBeLessThanOrEqual(width);
		await page.evaluate(axe.source);
		const { violations } = await page.evaluate(() => window.axe.run());
		expect(violations.map(({ id }) => id)).toEqual([]);
		expect(world.executed).toEqual([]);
		await run("unknown");
		expect(await text(page, "phase")).toContain("plan another deletion");
		expect(await text(page, "removal")).toContain("Not confirmed as deleted");
		expect(await text(page, "removal")).not.toContain("app_uploads");
		await press(page, "execute");
		await page.getByText("Result · unknown", { exact: true }).waitFor();
		expect(world.executed).toEqual(["cleanup"]);
		world.state.held = undefined;
		await press(page, "status");
		await observed(page);
		await plan();
		await run("recovered");
		expect(await text(page, "phase")).toContain("Deletion verified");
		expect(await text(page, "removal")).toContain("Nothing is left to delete");
		expect(await text(page, "removal")).toContain("Still kept");
		world.state.stored = ["volume app_data"];
		await press(page, "inspect");
		await page.getByText("Result · recovered", { exact: true }).waitFor();
		expect(await text(page, "removal")).not.toContain("app_data");
		expect(world.executed).toEqual(["cleanup", "cleanup"]);
	}, 60_000);
});

it("refuses a deletion planned or approved by anyone but the owner", async () => {
	const request = {
		action: "cleanup",
		target: "r1",
		budgetMicros: 0,
		expiresAtMs: Date.now() + 60_000,
	};
	const proposed = await world.session()({ intent: "propose", request });
	if (proposed.status !== "proposed") throw new Error("No proposal");
	world.state.user = "second";
	for (const body of [
		{ intent: "propose", request },
		{ intent: "approve", approval: proposed.approval },
		{ intent: "execute", operationId: proposed.approval.plan.operationId },
	]) {
		const reply = await fetch(
			world.url.replace("/operations", "/v1/operations"),
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		expect(reply.status).toBe(403);
		expect(await reply.text()).not.toContain("app_data");
	}
	expect(world.executed).toEqual([]);
	expect(world.state.stored).toHaveLength(2);
});

it("pauses by keyboard, reconnects after a lost result and resumes", async () => {
	const page = await open(1280, 900);
	await page.goto(world.url);
	await observed(page);
	await press(page, "pause");
	expect(await page.locator("#action").inputValue()).toBe("pause");
	await page.keyboard.press("Enter");
	await page.getByText("Result · proposed", { exact: true }).waitFor();
	await press(page, "approve");
	await page.getByText("Result · approved", { exact: true }).waitFor();
	let online = true;
	await page.route("**/v1/operations", async (route) => {
		const { intent } = route.request().postDataJSON();
		if (intent === "execute") {
			await route.fetch();
			online = false;
			return route.abort();
		}
		if (intent === "inspect" && !online) return route.abort();
		return route.continue();
	});
	await press(page, "execute");
	await page.getByText(/The result is uncertain/u).waitFor();
	expect(world.executed).toEqual(["pause"]);
	await page.reload();
	await page.getByText(/The result is uncertain/u).waitFor();
	online = true;
	await page.reload();
	await page.getByText("Result · recovered", { exact: true }).waitFor();
	expect(await text(page, "phase")).toContain("Pause verified");
	expect(new URL(page.url()).hash).toBe("");
	expect(world.executed).toEqual(["pause"]);
	await press(page, "status");
	await observed(page);
	expect(await text(page, "health")).toBe("Stopped");
	expect(await text(page, "next")).toContain("Plan a resume");
	expect(await page.locator("#pause").isVisible()).toBe(false);
	await page.unroute("**/v1/operations");
	await press(page, "resume");
	await page.keyboard.press("Enter");
	await page.getByText("Result · proposed", { exact: true }).waitFor();
	await press(page, "approve");
	await page.getByText("Result · approved", { exact: true }).waitFor();
	await press(page, "execute");
	await page.getByText("Result · recovered", { exact: true }).waitFor();
	expect(world.executed).toEqual(["pause", "resume"]);
}, 60_000);

it("offers a retry only when the deployment check confirms the failure", async () => {
	const page = await open(1280, 900);
	const degraded = ownerStates.find(
		({ condition }) => condition === "health-failed",
	);
	world.state.application = degraded?.application ?? {};
	await page.goto(world.url);
	await observed(page);
	expect(await text(page, "health")).toBe("Degraded");
	expect(await text(page, "next")).toContain("Diagnose again before planning");
	expect(await page.locator("#retry").isVisible()).toBe(false);
	world.state.condition = "health-failed";
	await press(page, "status");
	await observed(page);
	expect(await text(page, "next")).not.toContain("Diagnose again");
	await press(page, "retry");
	await page.keyboard.press("Enter");
	await page.getByText("Result · proposed", { exact: true }).waitFor();
	expect(world.executed).toEqual([]);
});

it("hides a superseded address once the deployment is stopped", async () => {
	const page = await open(1280, 900);
	world.state.condition = "stopped";
	await page.goto(world.url);
	await observed(page);
	expect(await text(page, "health")).toBe("Stopped");
	expect(await text(page, "checks")).not.toContain("Reachable");
	expect(await page.locator("#open").isVisible()).toBe(false);
	await press(page, "status");
	await observed(page);
	expect(await page.locator("#action").inputValue()).toBe("resume");
});

it("keeps a pending change across lost replies, failed checks and page links", async () => {
	const page = await open(1280, 900);
	await page.goto(world.url);
	await observed(page);
	await press(page, "pause");
	await page.keyboard.press("Enter");
	await page.getByText("Result · proposed", { exact: true }).waitFor();
	const lost = { approve: true, diagnose: false, inspect: false };
	await page.route("**/v1/operations", async (route) => {
		const { intent } = route.request().postDataJSON();
		if (intent === "approve" && lost.approve) {
			await route.fetch();
			return route.abort();
		}
		if (intent === "diagnose" && lost.diagnose) return route.abort();
		if (intent === "inspect" && lost.inspect) return route.abort();
		return route.continue();
	});
	await press(page, "approve");
	await page.getByText(/The result is uncertain/u).waitFor();
	const { hash } = new URL(page.url());
	expect(hash).toMatch(/^#[a-f0-9]{64}$/u);
	await press(page, "change");
	expect(new URL(page.url()).hash).toBe(hash);
	lost.diagnose = true;
	await page.reload();
	await page.getByText("Result · approved", { exact: true }).waitFor();
	await press(page, "load");
	expect(new URL(page.url()).hash).toBe(hash);
	lost.diagnose = false;
	lost.inspect = true;
	await page.reload();
	await page.getByText(/The result is uncertain/u).waitFor();
	lost.inspect = false;
	await press(page, "inspect");
	await page.getByText("Result · approved", { exact: true }).waitFor();
	expect(world.executed).toEqual([]);
	await press(page, "cancel");
	await page.getByText("Result · cancelled", { exact: true }).waitFor();
	expect(new URL(page.url()).hash).toBe("");
}, 60_000);

it("does not depend on the clock of the owner's device", async () => {
	const page = await open(1280, 900);
	await page.clock.install({ time: Date.now() + 360_000 });
	await page.goto(world.url);
	await observed(page);
	expect(await text(page, "health")).toBe("Running");
	await page.clock.fastForward(301_000);
	expect(await text(page, "health")).toBe("Observation out of date");
	expect(await page.locator("#open").isVisible()).toBe(false);
});

it("links a loopback address only on the computer that runs it", async () => {
	world.state.application = {
		tls: "loopback-only",
		address: "http://127.0.0.1:3000",
	};
	const page = await open(1280, 900);
	await page.goto(world.url);
	await observed(page);
	expect(await page.locator("#open").isVisible()).toBe(true);
	await using proxy = createServer((incoming, outgoing) => {
		const { accept, "content-type": type } = incoming.headers;
		const upstream = request(
			new URL(incoming.url ?? "/", world.url),
			{
				method: incoming.method,
				headers: { accept, "content-type": type ?? "application/json" },
			},
			(reply) => {
				outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
				reply.pipe(outgoing);
			},
		);
		incoming.pipe(upstream);
	});
	await once(proxy.listen(0, "127.0.0.1"), "listening");
	const address = proxy.address();
	assert(address instanceof Object);
	await page.goto(`http://${publicHost}:${address.port}/operations`);
	await observed(page);
	expect(await page.locator("#open").isVisible()).toBe(false);
	expect(await text(page, "next")).toContain(
		"Open http://127.0.0.1:3000 on the computer that runs it.",
	);
});

it("keeps an earlier pending change when a later approval or a check is refused", async () => {
	const page = await open(1280, 900);
	await page.goto(world.url);
	await observed(page);
	const propose = async () => {
		await press(page, "pause");
		await page.keyboard.press("Enter");
		await page.getByText("Result · proposed", { exact: true }).waitFor();
	};
	await propose();
	await press(page, "approve");
	await page.getByText("Result · approved", { exact: true }).waitFor();
	const { hash } = new URL(page.url());
	await press(page, "status");
	await observed(page);
	await propose();
	world.state.probe++;
	await press(page, "approve");
	await page.getByText(/plan or observation changed/u).waitFor();
	expect(new URL(page.url()).hash).toBe(hash);
	await page.route("**/v1/operations", (route) =>
		route.fulfill({
			status: 403,
			json: { status: "denied", reason: "resource_access" },
		}),
	);
	await page.reload();
	await page.getByText(/You do not have access/u).waitFor();
	expect(new URL(page.url()).hash).toBe(hash);
	await page.unroute("**/v1/operations");
	await page.reload();
	await page.getByText("Result · approved", { exact: true }).waitFor();
});

it("advises on the confirmed failure and keeps disk warnings while stopped", async () => {
	const page = await open(1280, 900);
	const [unhealthy, full] = ["health-failed", "volume-full"].map(
		(wanted) =>
			ownerStates.find(({ condition }) => condition === wanted)?.application,
	);
	world.state.application = { ...unhealthy, ...full };
	world.state.condition = "health-failed";
	await page.goto(world.url);
	await observed(page);
	expect(await text(page, "next")).toContain("Plan a retry");
	expect(await page.locator("#faults li").count()).toBe(2);
	world.state.condition = "stopped";
	await press(page, "status");
	await observed(page);
	expect(await text(page, "health")).toBe("Stopped");
	expect(await page.locator("#faults li").allTextContents()).toEqual([
		expect.stringContaining("Free space"),
	]);
});

it("signs in once through the printed link and keeps other browsers out", async () => {
	const code = "c".repeat(43);
	const guarded = await openApplicationWorld({ code });
	try {
		const link = new URL(`/operations/sign-in#${code}`, guarded.url).href;
		const page = await open(390, 844);
		await page.goto(guarded.url);
		await page.getByText(/Open the sign-in link/u).waitFor();
		await page.goto(link);
		await observed(page);
		expect(page.url()).toBe(guarded.url);
		expect(await page.context().cookies()).toEqual([]);
		const pending = "a".repeat(64);
		await page.goto(`${guarded.url}#${pending}`);
		await page.evaluate(() => localStorage.clear());
		await page.reload();
		await page.getByText(/Open the sign-in link/u).waitFor();
		expect(page.url()).toBe(`${guarded.url}#${pending}`);
		const other = await open(1280, 900);
		await other.goto(link);
		await other.getByText(/expired or was already used/u).waitFor();
		await other.goto(guarded.url);
		await other.getByText(/Open the sign-in link/u).waitFor();
		expect(await text(other, "facts")).toBe("");
	} finally {
		await guarded.close();
	}
}, 30_000);

it("asks the owner to confirm a reply and offers only attached changes", async () => {
	const local = await openApplicationWorld({ actions: ["retry", "pause"] });
	try {
		local.state.application = { ownerAccess: "unknown", model: "unknown" };
		const page = await open(1280, 900);
		await page.goto(local.url);
		await observed(page);
		expect(await text(page, "health")).toBe("Ready for sign-in");
		expect(await text(page, "next")).toContain("When it replies, confirm");
		expect(
			await page.locator("#action option:not([hidden])").allTextContents(),
		).toEqual(["Retry deployment", "Pause deployment"]);
		expect(await page.locator("#restore").isVisible()).toBe(false);
		expect(await text(page, "facts")).not.toContain("Restore point");
		await press(page, "confirm");
		await page.locator("#health", { hasText: "Running" }).waitFor();
		expect(local.state.confirmed).toBe("r1");
		expect(await page.locator("#confirm").isVisible()).toBe(false);
		local.state.condition = "stopped";
		local.state.probe++;
		await page.getByRole("button", { name: "Refresh status" }).click();
		await observed(page);
		expect(await page.locator("#resume").isVisible()).toBe(false);
		expect(await text(page, "next")).toContain("cannot resume it");
		expect(await page.locator("#plan").isVisible()).toBe(true);
	} finally {
		await local.close();
	}
	const removed = await openApplicationWorld({ actions: [] });
	try {
		removed.state.condition = "stopped";
		const page = await open(390, 844);
		await page.goto(removed.url);
		await observed(page);
		expect(await page.locator("#planning").isVisible()).toBe(false);
		expect(await page.locator("#change").isVisible()).toBe(false);
		removed.state.condition = "health-failed";
		removed.state.probe++;
		await page.getByRole("button", { name: "Diagnose" }).click();
		await observed(page);
		expect(await text(page, "next")).toContain("cannot retry it");
	} finally {
		await removed.close();
	}
}, 30_000);

it("restarts once, keeps a lost host unknown and only checks again", async () => {
	const page = await open(1280, 900);
	await page.goto(world.url);
	await observed(page);
	const propose = async () => {
		await press(page, "restart");
		await page.keyboard.press("Enter");
	};
	await propose();
	await page.getByText("Result · proposed", { exact: true }).waitFor();
	expect(await text(page, "review")).toContain("Stored data is kept");
	await press(page, "approve");
	await page.getByText("Result · approved", { exact: true }).waitFor();
	world.state.lostAfter = true;
	await press(page, "execute");
	await page.getByText("Result · unknown", { exact: true }).waitFor();
	expect(await text(page, "phase")).toContain("the result is unknown");
	expect(await text(page, "execute")).toBe("Check again");
	await press(page, "execute");
	await page.getByText("Result · unknown", { exact: true }).waitFor();
	await press(page, "status");
	await page.getByText(/The result is uncertain|Request refused/u).waitFor();
	const { hash } = new URL(page.url());
	expect(hash).toHaveLength(65);
	world.state.lost = false;
	await press(page, "status");
	await observed(page);
	expect(new URL(page.url()).hash).toBe("");
	expect(await page.locator("#id").inputValue()).toBe(hash.slice(1));
	await page.goto(`${world.url}${hash}`);
	await page.reload();
	await page.getByText("Result · unknown", { exact: true }).waitFor();
	await press(page, "execute");
	await page.getByText("Result · recovered", { exact: true }).waitFor();
	expect(await text(page, "phase")).toContain("Restart verified");
	expect(new URL(page.url()).hash).toBe("");
	expect(world.executed).toEqual(["restart"]);
	await press(page, "status");
	await observed(page);
	await propose();
	await page.getByText(/restarted less than five minutes ago/u).waitFor();
	expect(world.executed).toEqual(["restart"]);
}, 60_000);

it.each([
	["desktop", 1280, 900],
	["phone", 390, 844],
] as const)(
	"shows one alert per condition on a %s until it clears",
	async (_, width, height) => {
		const page = await open(width, height);
		const full = { usedMiB: 39_900, totalMiB: 40_000 };
		const failing = { backup: "failed", disk: full } as const;
		world.state.history = [failing, failing];
		world.state.application = failing;
		world.state.condition = "volume-full";
		await page.goto(world.url);
		await observed(page);
		const rows = page.locator("#faults li");
		expect(await rows.count()).toBe(2);
		expect(await rows.allTextContents()).toEqual([
			expect.stringMatching(/disk-full.*3 failed checks/u),
			expect.stringMatching(/backup.*3 failed checks/u),
		]);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth),
		).toBeLessThanOrEqual(width);
		world.state.application = { backup: "completed" };
		world.state.condition = "healthy";
		await page.getByRole("button", { name: "Refresh status" }).click();
		await observed(page);
		expect(await rows.count()).toBe(0);
		expect(await page.locator("#host").textContent()).toContain(
			"Completed. No restore was checked.",
		);
		world.state.history = undefined;
		await page.getByRole("button", { name: "Refresh status" }).click();
		await observed(page);
		expect(await rows.allTextContents()).toEqual([
			expect.stringContaining("Alert history is unavailable"),
		]);
		world.state.history = [failing, failing];
		world.state.application = { revision: "r2" };
		await page.getByRole("button", { name: "Refresh status" }).click();
		await observed(page);
		expect(await rows.allTextContents()).toEqual([
			expect.stringContaining("Alert history is unavailable"),
		]);
	},
);

it.each([
	["desktop", 1280, 900],
	["phone", 390, 844],
] as const)(
	"previews, downloads and erases the support report on a %s",
	async (_, width, height) => {
		const page = await open(width, height);
		const requests: string[] = [];
		page.on("request", (sent) => requests.push(new URL(sent.url()).origin));
		world.state.application = {
			name: "planted private chat",
			backup: "failed",
			logs: [],
		};
		await page.goto(world.url);
		await observed(page);
		await press(page, "report-preview");
		await page.getByText(/Report ready/u).waitFor();
		const preview = await text(page, "report");
		expect(preview).toContain('"condition": "backup"');
		for (const hidden of ["planted", "studio", "example.org", "browser"])
			expect(preview).not.toContain(hidden);
		await page.evaluate(axe.source);
		const { violations } = await page.evaluate(() => window.axe.run());
		expect(violations.map(({ id }) => id)).toEqual([]);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth),
		).toBeLessThanOrEqual(width);
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			press(page, "report-save"),
		]);
		expect(download.suggestedFilename()).toMatch(
			/^support-report-[a-f0-9]{24}\.json$/u,
		);
		expect(await readFile(await download.path(), "utf8")).toBe(preview);
		await press(page, "status");
		await observed(page);
		expect(await text(page, "report")).toBe(preview);
		world.state.lost = true;
		await press(page, "status");
		await page
			.locator("#application", { hasText: "Deployment controls" })
			.waitFor();
		await press(page, "report-cancel");
		await page.getByText("Report erased.", { exact: true }).waitFor();
		expect(await page.locator("#report").isVisible()).toBe(false);
		expect(new Set(requests)).toEqual(new Set([new URL(world.url).origin]));
	},
	60_000,
);

it("names who can check an unknown change when the owner did not run it", async () => {
	const invitation = {
		recipient: { kind: "user", id: "operator" },
		role: "operator",
		purpose: "restart",
		actions: ["read", "deploy"],
		expiresAtMs: Date.now() + 200_000,
	} as const;
	const owner = world.session("owner");
	const operator = world.session("operator");
	const offer = await owner({ intent: "preview", invitation });
	if (offer.status !== "previewed") throw new Error(offer.status);
	const { grantId } = offer;
	await owner({ intent: "invite", invitation, grantId });
	await operator({ intent: "accept", grantId });
	const plan = await operator({
		intent: "propose",
		request: {
			action: "restart",
			target: "r1",
			budgetMicros: 0,
			expiresAtMs: Date.now() + 100_000,
		},
	});
	if (plan.status !== "proposed") throw new Error(plan.status);
	const { approval, operationId } = plan;
	await owner({ intent: "approve", approval });
	world.state.lostAfter = true;
	expect(await operator({ intent: "execute", operationId })).toMatchObject({
		status: "unknown",
	});
	world.state.lost = false;
	const page = await open(1280, 900);
	await page.goto(`${world.url}#${operationId}`);
	await page.getByText("Result · unknown", { exact: true }).waitFor();
	await press(page, "execute");
	await page
		.getByText(/Only user operator can check this change again/u)
		.waitFor();
	expect(world.executed).toEqual(["restart"]);
});
