import { fileURLToPath } from "node:url";
import { it } from "vitest";

import { expectRivetEngineFixturePasses } from "./support/live-fixture.js";

it("submits and runs a durable job on an isolated Rivet 3 engine", {
	timeout: 65_000,
}, async () => {
	await expectRivetEngineFixturePasses(
		fileURLToPath(new URL("./fixtures/rivet3-job-live.mts", import.meta.url)),
		"rivet3-job-live-ok",
	);
});
