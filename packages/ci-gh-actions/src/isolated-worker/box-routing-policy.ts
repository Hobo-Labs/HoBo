/**
 * The box daemon's routing policy (ADR-0181, decision 4): the committed
 * `runnerRouting` block of `.hobo/ci.json` in the daemon's own checkout.
 *
 * No environment variable chooses a runner label, a tier, a pool, a slot
 * split, a limit or a reporter on the box (R2). The daemon reads the file once
 * at start. Missing and invalid policies prevent startup.
 *
 * At start the daemon also logs, once, the **names** (never the values) of
 * any routing environment variable still set on the box, so a box-local
 * override that stopped applying is visible.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_CI_PROJECT_PATH } from "../relay-routing.js";
import { parseRunnerRouting, type RunnerRouting } from "../runner-routing.js";

export type BoxRoutingPolicy = Readonly<{
	policy: RunnerRouting;
	path: string;
}>;

/** The one part of `.hobo/ci.json` the box reads; the rest is not its business. */
const Document = z.object({ runnerRouting: z.json().optional() });

/**
 * Load the required routing policy from the configured box checkout.
 */
export function readBoxRoutingPolicy(checkoutRoot: string): BoxRoutingPolicy {
	const path = join(checkoutRoot, DEFAULT_CI_PROJECT_PATH);
	if (!existsSync(path)) throw new Error(`missing box routing policy: ${path}`);
	let document: z.infer<typeof Document>;
	try {
		document = Document.parse(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		throw new Error(`invalid ${DEFAULT_CI_PROJECT_PATH}: not a JSON object`);
	}
	if (document.runnerRouting === undefined)
		throw new Error(`missing runnerRouting in ${path}`);
	const policy = parseRunnerRouting(document.runnerRouting);
	if (!policy)
		throw new Error(
			`invalid runnerRouting in ${DEFAULT_CI_PROJECT_PATH}: see schema/ci-project.schema.json`,
		);
	return { policy, path };
}
