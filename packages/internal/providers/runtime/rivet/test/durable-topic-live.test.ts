import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { runLiveFixture } from "./support/live-fixture.js";

const fixture = fileURLToPath(
	new URL("./fixtures/rivet-topic-live.mjs", import.meta.url),
);

it("executes the partial topic actor and client on a real Rivet 3 engine", {
	timeout: 90_000,
}, async () => {
	const result = await runLiveFixture({ fixture, budgetMs: 80_000 });
	expect(result.timedOut, result.stderr).toBe(false);
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	expect(result.stdout).toContain(
		"rivet-topic-partial-live-ok process-restart=unverified fault-placement=unverified ingress=unverified contention=unverified rollback=unverified old-owner-fence=unverified",
	);
});
