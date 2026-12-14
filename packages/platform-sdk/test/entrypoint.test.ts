import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as api from "../index.js";
import * as implementation from "@hobo/stations";

it("exposes the contracted entry point without duplicating its implementation", () => {
	const pact = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/entrypoint.pact.json", import.meta.url),
			"utf8",
		),
	);
	const { package_name, symbol } = pact.interactions[0].response.body;
	expect(package_name).toBe("@hobo-labs/platform-sdk");
	expect(Reflect.get(api, symbol)).toBeTypeOf("function");
	expect(Reflect.get(api, symbol)).toBe(Reflect.get(implementation, symbol));
});
