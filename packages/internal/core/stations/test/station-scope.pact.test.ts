import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import pact from "../contracts/pacts/station-scope.pact.json" with {
	type: "json",
};
import { createStationClient, initStation } from "../src/index.js";

type InitRequest = (typeof pact.interactions)[number]["request"];

let hoboHome: string;

beforeEach(() => {
	hoboHome = mkdtempSync(join(tmpdir(), "hobo-station-scope-"));
});

afterEach(() => {
	rmSync(hoboHome, { recursive: true, force: true });
});

function answer({ method, path, body }: InitRequest) {
	expect(`${method} ${path}`).toBe("POST /stations/init");
	const { created, stationId } = initStation({ hoboHome, ...body });
	const stored = createStationClient({ hoboHome, stationId });
	return {
		status: 200,
		body: {
			created,
			stationId,
			occupancy: stored.occupancy(),
			activeRail: stored.activeRail(),
		},
	};
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request)).toMatchObject(response);
});
