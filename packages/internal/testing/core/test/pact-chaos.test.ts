import { parsePactDocument } from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";
import { fetchFromTransport } from "../src/index.js";
import { pactBackedTransport } from "../src/pact-chaos.js";

const pact = parsePactDocument({
	consumer: { name: "TextConsumer" },
	provider: { name: "TextProvider" },
	interactions: [
		{
			description: "read an xml listing",
			request: { method: "GET", path: "/bucket?list-type=2" },
			response: {
				status: 200,
				headers: { "content-type": "application/xml" },
				body: "<ListBucketResult><Key>a</Key></ListBucketResult>",
			},
		},
		{
			description: "read a text object without a recorded content type",
			request: { method: "GET", path: "/bucket/object" },
			response: { status: 200, body: "aGVsbG8=" },
		},
		{
			description: "read a json record",
			request: { method: "GET", path: "/records/1" },
			response: { status: 200, body: { id: "1" } },
		},
		{
			description: "delete a record",
			request: { method: "DELETE", path: "/records/1" },
			response: { status: 204 },
		},
		{
			description: "check a missing object",
			request: { method: "HEAD", path: "/bucket/missing" },
			response: { status: 404 },
		},
	],
	metadata: { pactSpecification: { version: "3.0.0" } },
});

async function call(method: "GET" | "HEAD", path: string) {
	return pactBackedTransport(pact).transport({
		method,
		url: `https://provider.example.test${path}`,
		headers: {},
		timeoutMs: 1_000,
		maxResponseBytes: 4_096,
	});
}

describe("pactBackedTransport response bodies", () => {
	it("serves a recorded text body verbatim with its recorded content type", async () => {
		expect(await call("GET", "/bucket?list-type=2")).toEqual({
			status: 200,
			headers: { "content-type": "application/xml" },
			body: "<ListBucketResult><Key>a</Key></ListBucketResult>",
		});
	});

	it("adds no content type the pact does not record for a text body", async () => {
		expect(await call("GET", "/bucket/object")).toEqual({
			status: 200,
			headers: {},
			body: "aGVsbG8=",
		});
	});

	it("serves a recorded object body as JSON", async () => {
		const response = await call("GET", "/records/1");
		expect(response.headers).toEqual({ "content-type": "application/json" });
		expect(JSON.parse(response.body)).toEqual({ id: "1" });
	});

	it("serves an empty body where the pact records none", async () => {
		expect(await call("HEAD", "/bucket/missing")).toEqual({
			status: 404,
			headers: {},
			body: "",
		});
	});

	it("lets a fetch-based driver receive a recorded null-body status", async () => {
		const world = pactBackedTransport(pact);
		const response = await fetchFromTransport(world.transport)(
			"https://provider.example.test/records/1",
			{ method: "DELETE" },
		);
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		expect(world.countUnmatched()).toBe(0);
	});
});

describe("fetchFromTransport request bodies", () => {
	async function sent(body: BodyInit, headers: HeadersInit = {}) {
		const seen: { body?: string; headers: Readonly<Record<string, string>> }[] =
			[];
		await fetchFromTransport(async (request) => {
			seen.push(request);
			return { status: 200, headers: {}, body: "" };
		})("https://provider.example.test/login/oauth/access_token", {
			method: "POST",
			body,
			headers,
		});
		return seen[0];
	}

	it("sends a form body as fetch would, with its content type", async () => {
		expect(
			await sent(new URLSearchParams({ code: "c", client_id: "Iv1.x" })),
		).toMatchObject({
			body: "code=c&client_id=Iv1.x",
			headers: {
				"content-type": "application/x-www-form-urlencoded;charset=UTF-8",
			},
		});
	});

	it("keeps a content type the caller set", async () => {
		expect(
			await sent(new URLSearchParams({ code: "c" }), {
				"content-type": "application/x-www-form-urlencoded",
			}),
		).toMatchObject({
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
	});

	it("sends a binary body as its text", async () => {
		expect((await sent(new TextEncoder().encode('{"a":1}'))).body).toBe(
			'{"a":1}',
		);
	});

	it("sends a string body unchanged and adds no content type", async () => {
		expect(await sent('{"a":1}')).toEqual(
			expect.objectContaining({ body: '{"a":1}', headers: {} }),
		);
	});
});

it("keeps declaration order and body precedence within a replay route", async () => {
	const write = {
		method: "POST",
		path: "/records",
		headers: { "X-Mode": "write" },
	};
	const world = pactBackedTransport(
		parsePactDocument({
			...pact,
			interactions: [
				{
					description: "other verb",
					request: { method: "GET", path: "/records" },
					response: { status: 204 },
				},
				...[undefined, 1, 2, 2].map((value, index) => ({
					description: `write ${index}`,
					request: value === undefined ? write : { ...write, body: { value } },
					response: { status: 200 + index },
				})),
			],
		}),
	);
	const send = async (value: number, mode = "write") =>
		world.transport({
			method: "POST",
			url: "https://provider.example.test/records",
			headers: { "x-mode": mode },
			body: JSON.stringify({ value, extra: true }),
			timeoutMs: 1000,
			maxResponseBytes: 4096,
		});
	expect((await send(2)).status).toBe(202);
	expect((await send(3)).status).toBe(201);
	expect((await send(1, "read")).status).toBe(200);
	expect(
		world.fidelityViolations().map(({ kind, callIndex }) => [kind, callIndex]),
	).toEqual([
		["body-mismatch", 1],
		["header-mismatch", 2],
	]);
});

it("checks the method and query even for a single interaction", async () => {
	const world = pactBackedTransport({
		...pact,
		interactions: pact.interactions.slice(0, 1),
	});
	for (const [method, path] of [
		["HEAD", "/bucket?list-type=2"],
		["GET", "/bucket"],
	] as const) {
		const response = await world.transport({
			method,
			url: `https://provider.example.test${path}`,
			headers: {},
			timeoutMs: 1000,
			maxResponseBytes: 4096,
		});
		expect(response.status).toBe(404);
	}
	expect(world.countUnmatched()).toBe(2);
});
