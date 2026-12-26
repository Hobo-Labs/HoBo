import axe from "axe-core";
import { chromium, type Page } from "playwright";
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

export async function inspect(page: Page, width: number) {
	expect(
		await page.evaluate(() => document.documentElement.scrollWidth),
	).toBeLessThanOrEqual(width);
	const { violations } = (await page.evaluate(
		`(() => { ${axe.source}; return window.axe.run() })()`,
	)) as Awaited<ReturnType<typeof axe.run>>;
	expect(violations.map(({ id }) => id)).toEqual([]);
}

export async function tabTo(page: Page, name: string) {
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
