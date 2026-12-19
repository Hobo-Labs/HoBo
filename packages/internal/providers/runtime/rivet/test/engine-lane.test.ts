import { expect, it } from "vitest";

import {
	assertRivetLiveEngineLane,
	runLiveFixture,
} from "./support/live-fixture.js";

it("refuses to start a live engine fixture outside the bounded live project", async () => {
	expect(assertRivetLiveEngineLane).toThrow(
		/runs only in the vitest `live` project/,
	);
	await expect(
		runLiveFixture({ fixture: "unreachable.mts", budgetMs: 1 }),
	).rejects.toThrow(/bounds concurrent engines/);
});
