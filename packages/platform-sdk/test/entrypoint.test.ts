import { readFileSync } from "node:fs";
import * as implementation from "@hobo/stations";
import { expect, it } from "vitest";
import * as api from "../index.js";

it("exposes the contracted entry point without duplicating its implementation", () => {
	const pact = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/entrypoint.pact.json", import.meta.url),
			"utf8",
		),
	);
	const { package_name, symbol } = pact.interactions[0].response.body;
	expect(package_name).toBe("@hobo-labs/platform-sdk");
	expect(symbol).toBe("station");
	expect(api.station).toBeTypeOf("function");
	expect(api.station).toBe(implementation.station);
});
