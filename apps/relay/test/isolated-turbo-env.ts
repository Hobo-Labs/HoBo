import { createRequire } from "node:module";
import {
	type EnvironmentValues,
	environmentOverlay,
	type OverlayScope,
} from "@hobo/core/scoped-overlay";
import { afterAll, beforeAll } from "vitest";
import { z } from "zod";
import { LOCAL_REPO_ENV } from "../../../scripts/lib/pins-git-core.js";

function isTurboEnv(name: string): boolean {
	return (
		name.startsWith("TURBO_") ||
		LOCAL_REPO_ENV.some((repoName) => repoName === name)
	);
}

export function isolateTurboEnv(): void {
	let isolation: OverlayScope<EnvironmentValues> | undefined;
	beforeAll(() => {
		const unset = Object.keys(process.env)
			.filter(isTurboEnv)
			.map((name) => [name, undefined]);
		isolation = environmentOverlay().open(Object.fromEntries(unset));
	});
	afterAll(() => isolation?.close());
}

export const fixturePackageManager = z
	.object({ packageManager: z.string().regex(/^pnpm@/u) })
	.parse(
		createRequire(import.meta.url)("../../../package.json"),
	).packageManager;
