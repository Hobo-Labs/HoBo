import { chromium } from "playwright";

let probe: Promise<boolean> | undefined;

async function launches(): Promise<boolean> {
	try {
		await (await chromium.launch({ headless: true })).close();
		return true;
	} catch (error) {
		if (process.env.CI === "true" || process.env.HOBO_REQUIRE_BROWSER === "1")
			throw new Error(
				"this test needs Playwright's Chromium here (CI or HOBO_REQUIRE_BROWSER=1): run `pnpm exec playwright install chromium-headless-shell`",
				{ cause: error },
			);
		return false;
	}
}

export function browserAvailable(): Promise<boolean> {
	probe ??= launches();
	return probe;
}
