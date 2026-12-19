import { fileURLToPath } from "node:url";
import { it } from "vitest";

import { expectRivetEngineFixturePasses } from "./support/live-fixture.js";

it("runs the distributed journal, durable queue and document actor on an isolated Rivet 3 engine", {
	timeout: 65_000,
}, async () => {
	await expectRivetEngineFixturePasses(
		fileURLToPath(new URL("./fixtures/rivet3-live.mjs", import.meta.url)),
		"rivet3-live-ok",
	);
});
