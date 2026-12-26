import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type Browser, chromium, type Page } from "playwright";
import { servePage } from "./serve.js";
import { supabaseStack } from "./supabase-stack.js";
import {
	type SupabaseConnection,
	supabaseTracker,
} from "./supabase-tracker.js";

type Person = { readonly email: string; readonly password: string };
type Step = (name: string) => void;

const place = { project: "hobo-issue-tracker-check", port: 14421 };
const wait = 15_000;
const note = "The runner on the left is bent.\n";
const noteName = "note.txt";
const newTitle = "Repair the top drawer";

const person = (name: string): Person => ({
	email: `${name}@example.com`,
	password: randomBytes(12).toString("hex"),
});
const textFile = (name: string, text: string) => ({
	name,
	mimeType: "text/plain",
	buffer: Buffer.from(text),
});
const issues = (page: Page) => page.locator("[data-issues] > li");
const problem = (page: Page) =>
	page.locator("[data-problem]", { hasText: "That didn’t work." });
const status = (page: Page, value: string) =>
	issues(page).locator("[data-status]", { hasText: value });

async function open(browser: Browser, url: string) {
	const context = await browser.newContext();
	context.setDefaultTimeout(wait);
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

async function enter(page: Page, { email, password }: Person, button: string) {
	await page.getByLabel("Email").fill(email);
	await page.getByLabel("Password").fill(password);
	await page.getByRole("button", { name: button }).click();
}

async function ready(page: Page, { email }: Person) {
	await page.locator("[data-account]", { hasText: email }).waitFor();
	await page
		.locator("[data-live]", { hasText: "Changes appear as they happen." })
		.waitFor();
}

async function readFileFrom(page: Page, name: string) {
	const download = page.waitForEvent("download");
	await page.getByRole("button", { name: `Download ${name}` }).click();
	return readFile(await (await download).path(), "utf8");
}

async function useTracker(
	browser: Browser,
	url: string,
	connection: SupabaseConnection,
	step: Step,
) {
	const ana = person("ana");
	const bo = person("bo");

	const page = await open(browser, url);
	await enter(page, ana, "Sign in");
	await problem(page).waitFor();
	step("refuses a sign-in before the account exists");

	await enter(page, ana, "Create account");
	await ready(page, ana);
	assert.equal(await issues(page).count(), 0);
	step("starts a new account with no issues");

	const boPage = await open(browser, url);
	await enter(boPage, bo, "Create account");
	await ready(boPage, bo);
	const boTracker = supabaseTracker(connection, { remember: false });
	await boTracker.signIn(bo.email, bo.password);
	let boEvents = 0;
	const stopWatching = await new Promise<() => Promise<void>>((resolve) => {
		const stop = boTracker.watch(
			() => {
				boEvents += 1;
			},
			(isReady) => isReady && queueMicrotask(() => resolve(stop)),
		);
	});

	const anaTab = await page.context().newPage();
	await anaTab.goto(url);
	await ready(anaTab, ana);
	await page.bringToFront();

	await page.getByRole("button", { name: "Add issue" }).click();
	await problem(page).waitFor();
	assert.equal(await issues(page).count(), 0);
	step("refuses an issue without a title");

	await page.getByLabel("New issue").fill("Repair the drawer");
	await page.getByRole("button", { name: "Add issue" }).click();
	await status(page, "open").waitFor();
	await status(anaTab, "open").waitFor();
	step("shows a new issue in a second tab without a reload");

	const draft = "Still typing";
	await issues(anaTab).getByLabel("Title").fill(draft);
	await issues(page).getByLabel("Title").fill(newTitle);
	await page.getByRole("button", { name: "Save title" }).click();
	await page.getByRole("button", { name: "Mark done" }).click();
	await status(page, "done").waitFor();
	await status(anaTab, "done").waitFor();
	assert.equal(await issues(anaTab).getByLabel("Title").inputValue(), draft);
	step("keeps a title being typed when another tab changes the issue");

	await page.getByRole("button", { name: "Reopen" }).click();
	await status(page, "open").waitFor();
	assert.equal(await issues(page).getByLabel("Title").inputValue(), newTitle);
	step("renames, completes and reopens the issue");

	await page
		.getByLabel("Attach a file")
		.setInputFiles(textFile("old.txt", "Old"));
	assert.equal(await readFileFrom(page, "old.txt"), "Old");
	await page
		.getByLabel("Attach a file")
		.setInputFiles(textFile("a".repeat(220), "Too long"));
	await problem(page).waitFor();
	assert.equal(await readFileFrom(page, "old.txt"), "Old");
	step("keeps the stored file when a new one is refused");

	await page
		.getByLabel("Attach a file")
		.setInputFiles(textFile(noteName, note));
	assert.equal(await readFileFrom(page, noteName), note);
	step("replaces a file and returns the new bytes");

	const anaTracker = supabaseTracker(connection, { remember: false });
	await anaTracker.signIn(ana.email, ana.password);
	const [issue] = await anaTracker.list();
	assert.ok(issue);
	await boPage.reload();
	await ready(boPage, bo);
	assert.equal(await issues(boPage).count(), 0);
	assert.deepEqual(await boTracker.list(), []);
	await assert.rejects(boTracker.rename(issue.id, "Taken over"));
	await assert.rejects(boTracker.setStatus(issue.id, "done"));
	await assert.rejects(boTracker.readAttachment(issue.id));
	step("keeps another account from reading or changing the issue");

	const own = await boTracker.create("Water the plants");
	await assert.doesNotReject(async () => {
		const deadline = Date.now() + wait;
		while (boEvents === 0) {
			if (Date.now() > deadline) throw new Error("No event arrived.");
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	});
	assert.equal(boEvents, 1);
	assert.deepEqual(
		(await boTracker.list()).map(({ id }) => id),
		[own.id],
	);
	assert.deepEqual(await anaTracker.list(), [issue]);
	step("sends each account only its own changes");

	await stopWatching();
	const visitor = supabaseTracker(connection, { remember: false });
	await assert.rejects(visitor.list());
	await assert.rejects(visitor.create("No account"));
	step("refuses a visitor who has not signed in");

	const cy = person("cy");
	const cyTracker = supabaseTracker(connection, { remember: false });
	await cyTracker.signUp(cy.email, cy.password);
	const many = 201;
	await Promise.all(
		Array.from({ length: many }, (_, index) =>
			cyTracker.create(`Issue ${index}`),
		),
	);
	assert.equal((await cyTracker.list()).length, many);
	step("lists more issues than one response holds");

	const otherTab = await boPage.context().newPage();
	await otherTab.goto(url);
	await ready(otherTab, bo);
	for (const next of [cy, bo, cy, bo, cy]) {
		await otherTab.getByRole("button", { name: "Sign out" }).click();
		await boPage.locator("[data-sign-in]").waitFor();
		await enter(otherTab, next, "Sign in");
		await ready(boPage, next);
	}
	assert.equal(await boPage.locator("[data-problem]").textContent(), "");
	await issues(boPage)
		.nth(many - 1)
		.waitFor();
	assert.equal(await issues(boPage).count(), many);
	step("follows a change of account made in another tab");
	return { ana, anaTab, anaTracker, boPage, page };
}

export async function checkIssueTracker(report: Step) {
	const stack = supabaseStack(place);
	const steps: string[] = [];
	const inRun =
		(run: string): Step =>
		(name) => {
			steps.push(`${run}: ${name}`);
			report(`${run}: ${name}`);
		};
	await stack.remove();
	assert.deepEqual(await stack.leftovers(), []);
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	const browser = await chromium.launch(
		executablePath ? { executablePath } : {},
	);
	try {
		const first = inRun("clean start");
		const connection = await stack.start();
		const software = [
			...(await stack.software()),
			`chromium:${browser.version()}`,
		];
		for (const port of await stack.publishedPorts())
			assert.match(port, /^127\.0\.0\.1:/u);
		first("listens on this computer only");
		await using site = await servePage(0);
		site.connect(connection);
		const { ana, anaTab, anaTracker, boPage, page } = await useTracker(
			browser,
			site.url,
			connection,
			first,
		);

		await stack.stop();
		await page.getByRole("button", { name: "Mark done" }).click();
		await problem(page).waitFor();
		first("says so when the backend is stopped");
		await boPage.getByRole("button", { name: "Sign out" }).click();
		await boPage.locator("[data-sign-in]").waitFor();
		assert.equal(await issues(boPage).count(), 0);
		first("signs out on screen when the backend is stopped");

		const second = inRun("restart");
		await stack.start();
		const returned = await open(browser, site.url);
		await enter(returned, ana, "Sign in");
		await ready(returned, ana);
		await status(returned, "open").waitFor();
		assert.equal(
			await issues(returned).getByLabel("Title").inputValue(),
			newTitle,
		);
		assert.equal(await readFileFrom(returned, noteName), note);
		second("keeps the account, the issue and the file");

		const [kept] = await anaTracker.list();
		assert.ok(kept);
		await anaTracker.setStatus(kept.id, "done");
		await status(anaTab, "done").waitFor();
		second("shows changes in a tab that lost its connection");

		const third = inRun("after reset");
		await stack.remove();
		assert.deepEqual(await stack.leftovers(), []);
		await stack.start();
		const emptied = await open(browser, site.url);
		await enter(emptied, ana, "Sign in");
		await problem(emptied).waitFor();
		await anaTab.reload();
		await anaTab.locator("[data-sign-in]").waitFor();
		third("the old account is gone, also where it was signed in");
		await useTracker(browser, site.url, connection, third);
		return { software, steps };
	} finally {
		await browser.close();
		await stack.remove();
		assert.deepEqual(await stack.leftovers(), []);
	}
}
