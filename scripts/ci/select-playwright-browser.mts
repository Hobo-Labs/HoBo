import { appendFileSync } from "node:fs";
import { selectPlaywrightBrowser } from "../lib/playwright-headless-shell-install.mts";

const output = process.env.GITHUB_OUTPUT;
const githubEnv = process.env.GITHUB_ENV;
if (!output || !githubEnv)
	throw new Error("GitHub Actions output paths required");
const selected = selectPlaywrightBrowser(process.env);
appendFileSync(output, `install=${selected.install}\n`);
if (selected.browsersRoot !== undefined)
	appendFileSync(
		githubEnv,
		`PLAYWRIGHT_BROWSERS_PATH=${selected.browsersRoot}\n`,
	);
