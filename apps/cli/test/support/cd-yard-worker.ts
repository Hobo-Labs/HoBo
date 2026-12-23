import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runCdReleaseCommand } from "../../src/cd-release-cli.js";
import { app, openReviewedYard, yardCredentials } from "./cd-yard-fixture.js";

const [aheadMs, verb, releaseId, planDigest, key] = process.argv.slice(2);
const home = process.cwd();
if (
	!releaseId ||
	!planDigest ||
	!key ||
	(verb !== "execute" && verb !== "recover")
)
	throw new Error("Name the clock, verb, release, plan and key");

const active = JSON.parse(await readFile(join(home, "active.json"), "utf8"));
const now = () => Date.now() + Number(aheadMs);
const issuedAt = now();
const yard = await openReviewedYard(
	home,
	now,
	yardCredentials(
		() => active,
		() => issuedAt,
	),
);
try {
	const result = await runCdReleaseCommand(
		[
			verb,
			"--app",
			app,
			"--subject",
			releaseId,
			"--plan-digest",
			planDigest,
			"--json",
			"--expected-version",
			"2",
			"--idempotency-key",
			key,
			"--reason",
			"Process stop trial",
			"--reviewed",
		],
		yard.client(verb === "recover" ? "responder" : "executor"),
	);
	process.stdout.write(result.stdout);
} finally {
	await yard.runtime.close();
}
