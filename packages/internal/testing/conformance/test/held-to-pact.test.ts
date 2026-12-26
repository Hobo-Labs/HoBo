import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { heldToPact } from "../src/cloud/held-to-pact.js";

const RECORDED = [
	{
		request: { method: "GET", path: "/v1/buckets/assets" },
		response: { status: 200, body: { name: "assets", tags: [], owner: null } },
	},
	{
		request: { method: "GET", path: "/v1/buckets" },
		response: { status: 200, body: { buckets: [] } },
	},
	{
		request: { method: "DELETE", path: "/v1/buckets/assets?force=true" },
		response: { status: 204 },
	},
];

let directory: string;
let contracts: URL;

beforeAll(() => {
	directory = mkdtempSync(join(tmpdir(), "held-to-pact-"));
	contracts = pathToFileURL(`${directory}/`);
	writeFileSync(
		join(directory, "provider.pact.json"),
		JSON.stringify({ interactions: RECORDED }),
	);
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

function ask(
	method: TransportRequest["method"],
	path: string,
	status: number,
	body?: JsonValue,
) {
	const answer: HttpTransport = async () => ({
		status,
		headers: {},
		body: body === undefined ? "" : JSON.stringify(body),
	});
	return heldToPact(
		contracts,
		answer,
	)({
		method,
		url: `https://provider.example${path}`,
		headers: {},
		timeoutMs: 1,
		maxResponseBytes: 1024,
	});
}

const BUCKET = { name: "uploads", tags: ["a"], owner: "hobo" };

describe("a fake held to its pact", () => {
	it.each([
		[
			"the recorded shape with other values",
			"GET",
			"/v1/buckets/up",
			200,
			BUCKET,
		],
		[
			"a null where the pact records a value",
			"GET",
			"/v1/buckets/up",
			200,
			{ ...BUCKET, name: null },
		],
		["a recorded empty success", "DELETE", "/v1/buckets/up", 204, undefined],
		[
			"a refusal no pact records",
			"PUT",
			"/v1/anything",
			409,
			{ error: "taken" },
		],
	] as const)(
		"may answer with %s",
		async (_case, method, path, status, body) => {
			await expect(ask(method, path, status, body)).resolves.toMatchObject({
				status,
			});
		},
	);

	it.each([
		[
			"a call no pact records",
			"PUT",
			"/v1/buckets/up",
			200,
			BUCKET,
			/no pact records that call/u,
		],
		[
			"another collection's success",
			"GET",
			"/v1/databases/up/x",
			200,
			{},
			/no pact records that call/u,
		],
		[
			"another status",
			"DELETE",
			"/v1/buckets/up",
			200,
			{},
			/status 200, not 204/u,
		],
		[
			"a missing field",
			"GET",
			"/v1/buckets/up",
			200,
			{ name: "up", owner: null },
			/no tags/u,
		],
		[
			"a field of another type",
			"GET",
			"/v1/buckets/up",
			200,
			{ ...BUCKET, tags: "a" },
			/tags of type string, not array/u,
		],
		[
			"a body of another type",
			"GET",
			"/v1/buckets",
			200,
			[],
			/a body of type array, not object/u,
		],
		[
			"a body where none is recorded",
			"DELETE",
			"/v1/buckets/up",
			204,
			{},
			/a body where none is recorded/u,
		],
	] as const)(
		"may not answer with %s",
		async (_case, method, path, status, body, reason) => {
			await expect(ask(method, path, status, body)).rejects.toThrow(reason);
		},
	);
});
