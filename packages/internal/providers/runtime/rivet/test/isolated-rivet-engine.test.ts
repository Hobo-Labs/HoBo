import { expect, it } from "vitest";

import { LOWEST_FIXTURE_PORT } from "./fixtures/isolated-rivet-engine.mts";

it("reserves engine ports only above the last port fetch blocks", async () => {
	await expect(
		fetch(`http://127.0.0.1:${LOWEST_FIXTURE_PORT - 1}/namespaces`),
	).rejects.toMatchObject({ cause: { message: "bad port" } });
});
