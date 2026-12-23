import { expect, it } from "vitest";

import { LOWEST_ENGINE_PORT } from "./rivet-engine.mjs";

it("reserves engine ports only above the last port fetch blocks", async () => {
	await expect(
		fetch(`http://127.0.0.1:${LOWEST_ENGINE_PORT - 1}/namespaces`),
	).rejects.toMatchObject({ cause: { message: "bad port" } });
});
