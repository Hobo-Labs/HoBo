import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import pact from "../contracts/wit-surface.consumer.pact.json" with {
	type: "json",
};
import {
	extractWitContract,
	interfaceRefFromPin,
	loadToolchainLock,
	verifyVendoredWit,
} from "../src/index.js";

const PACKAGE_ROOT = join(import.meta.dirname, "..");

async function surface() {
	const lock = await loadToolchainLock(join(PACKAGE_ROOT, "wit-lock.json"));
	const { pins } = await verifyVendoredWit(lock, PACKAGE_ROOT);
	const world = extractWitContract(
		await readFile(join(PACKAGE_ROOT, "wit", "hobo-sdk.wit"), "utf8"),
	);
	return {
		package: `${world.package}@${world.version}`,
		interfaces: world.imports.flatMap((imported) =>
			pins
				.filter((pin) => interfaceRefFromPin(pin) === imported)
				.map((pin) => pin.id),
		),
	};
}

it.each(pact.interactions)("$description", async ({ request, response }) => {
	expect(`${request.method} ${request.path}`).toBe("GET /wit/surface");
	expect({ status: 200, body: await surface() }).toEqual(response);
});
