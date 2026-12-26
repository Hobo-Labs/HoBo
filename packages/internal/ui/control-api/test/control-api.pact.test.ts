import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/control-api.pact.json" with {
	type: "json",
};
import { createControlApiServer } from "../src/index.js";

it.each(pact.interactions)("$description", async ({ request, response }) => {
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-control-api-pact-"));
	const server = await createControlApiServer({ hoboHome, port: 0 });
	const headers = { "content-type": "application/json" };
	try {
		await fetch(`${server.url}/v1/station/init`, {
			method: "POST",
			headers,
			body: JSON.stringify({ name: "local", tenant: "local" }),
		});
		const url = new URL(request.path, server.url);
		if ("query" in request)
			url.search = new URLSearchParams(request.query).toString();
		const init: RequestInit = { method: request.method, headers };
		if ("body" in request) init.body = JSON.stringify(request.body);
		const answer = await fetch(url, init);
		const body = await answer.json();
		expect({ status: answer.status, body }).toMatchObject(response);
	} finally {
		await server.close();
		rmSync(hoboHome, { recursive: true, force: true });
	}
});
