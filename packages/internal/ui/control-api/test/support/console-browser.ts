import axe from "axe-core";
import { type Browser, chromium, type Page } from "playwright";
import { expect } from "vitest";

declare global {
	interface Window {
		axe: typeof axe;
	}
}

export function openBrowser() {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	return chromium.launch(executablePath ? { executablePath } : {});
}

async function inspect(page: Page, width: number) {
	expect(
		await page.evaluate(() => document.documentElement.scrollWidth),
	).toBeLessThanOrEqual(width);
	const { violations } = (await page.evaluate(
		`(() => { ${axe.source}; return window.axe.run() })()`,
	)) as Awaited<ReturnType<typeof axe.run>>;
	expect(violations.map(({ id }) => id)).toEqual([]);
}

async function tabTo(page: Page, name: string) {
	for (let step = 0; step < 30; step++) {
		await page.keyboard.press("Tab");
		const focused = page.locator(":focus");
		if ((await focused.count()) === 0) continue;
		const outline = await focused.evaluate(
			(element) => getComputedStyle(element).outlineStyle,
		);
		expect(outline).toBe("solid");
		const label = await focused.evaluate(
			(element) =>
				(element instanceof HTMLInputElement ||
				element instanceof HTMLTextAreaElement ||
				element instanceof HTMLSelectElement
					? (element.labels?.[0]?.firstChild?.textContent ?? element.name)
					: (element.getAttribute("aria-label") ?? element.textContent)) ?? "",
		);
		if (label.trim() === name) return;
	}
	throw new Error(`Keyboard focus never reached ${name}`);
}

export async function openVisitor(
	browser: Browser,
	{
		width,
		height,
		colorScheme,
	}: Readonly<{ width: number; height: number; colorScheme: "light" | "dark" }>,
) {
	const context = await browser.newContext({
		viewport: { width, height },
		colorScheme,
	});
	const page = await context.newPage();
	const problems: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error") problems.push(message.text());
	});
	const enter = async () => {
		const staysOnThePage = await page
			.locator(":focus")
			.evaluate((focused) =>
				focused.matches(
					'summary, a[href^="#"], form:invalid :is(button, input)',
				),
			);
		await Promise.all([
			staysOnThePage ? undefined : page.waitForEvent("load"),
			page.keyboard.press("Enter"),
		]);
	};
	const reach = (name: string) => tabTo(page, name);
	return {
		page: {
			addInitScript: page.addInitScript.bind(page),
			exposeFunction: page.exposeFunction.bind(page),
			getByLabel: page.getByLabel.bind(page),
			getByRole: page.getByRole.bind(page),
			getByText: page.getByText.bind(page),
			locator: page.locator.bind(page),
			waitForURL: page.waitForURL.bind(page),
		},
		problems,
		enter,
		tabTo: reach,
		open: (url: string) => page.goto(url),
		reload: () => page.reload(),
		type: (text: string) => page.keyboard.type(text),
		paste: (text: string) => page.keyboard.insertText(text),
		async follow(name: string) {
			await reach(name);
			await enter();
		},
		async replace(label: string, value: string) {
			await reach(label);
			await page.keyboard.press("ControlOrMeta+A");
			await page.keyboard.type(value);
		},
		heading: (name: string, level = 1) =>
			page.getByRole("heading", { name, exact: true, level }).waitFor(),
		inspect: () => inspect(page, width),
		close: () => context.close(),
	};
}
