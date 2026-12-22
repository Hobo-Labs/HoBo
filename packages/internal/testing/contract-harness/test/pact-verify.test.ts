import { describe, expect, it } from "vitest";
import { createMockProviderFromPact } from "../src/mock.js";
import { parsePactDocument } from "../src/pact.js";
import { type ProviderStub, verifyPact } from "../src/verify.js";

const pact = parsePactDocument({
	consumer: { name: "TestConsumer" },
	provider: { name: "TestProvider" },
	interactions: [
		{
			description: "happy path",
			request: { method: "GET", path: "/items" },
			response: {
				status: 200,
				headers: { "content-type": "application/json" },
				body: { id: 1, name: "alpha" },
			},
		},
	],
	metadata: { pactSpecification: { version: "3.0.0" } },
});

function stubFrom(name: string, handler: ProviderStub["handle"]): ProviderStub {
	return { name, handle: handler };
}

describe("verifyPact", () => {
	it("passes when provider returns extra fields", async () => {
		const provider = stubFrom("TestProvider", () => ({
			status: 200,
			headers: { "content-type": "application/json" },
			body: { id: 1, name: "alpha", extra: "tolerated" },
		}));

		const report = await verifyPact(pact, provider);
		expect(report.ok).toBe(true);
		expect(report.failures).toHaveLength(0);
	});

	it("fails when a declared body field is missing", async () => {
		const provider = stubFrom("TestProvider", () => ({
			status: 200,
			headers: { "content-type": "application/json" },
			body: { id: 1 },
		}));

		const report = await verifyPact(pact, provider);
		expect(report.ok).toBe(false);
		expect(report.failures[0]?.reason).toMatch(/name/);
	});

	it("fails on wrong status", async () => {
		const provider = stubFrom("TestProvider", () => ({
			status: 500,
			headers: { "content-type": "application/json" },
			body: { id: 1, name: "alpha" },
		}));

		const report = await verifyPact(pact, provider);
		expect(report.ok).toBe(false);
		expect(report.failures[0]?.reason).toMatch(/status/);
	});

	it("fails on wrong declared header", async () => {
		const provider = stubFrom("TestProvider", () => ({
			status: 200,
			headers: { "content-type": "text/plain" },
			body: { id: 1, name: "alpha" },
		}));

		const report = await verifyPact(pact, provider);
		expect(report.ok).toBe(false);
		expect(report.failures[0]?.reason).toMatch(/content-type/);
	});

	it("fails when provider identity does not match the pact", async () => {
		const provider = stubFrom("OtherProvider", () => ({
			status: 200,
			headers: { "content-type": "application/json" },
			body: { id: 1, name: "alpha" },
		}));

		const report = await verifyPact(pact, provider);
		expect(report.ok).toBe(false);
		expect(report.failures[0]?.description).toBe("provider identity");
		expect(report.failures[0]?.reason).toMatch(/TestProvider/);
	});

	it("matches a declared header whatever the case of its name", async () => {
		const provider = stubFrom("TestProvider", () => ({
			status: 200,
			headers: { "Content-Type": "application/json" },
			body: { id: 1, name: "alpha" },
		}));

		const report = await verifyPact(pact, provider);
		expect(report.failures).toEqual([]);
		expect(report.ok).toBe(true);
	});

	it.each([
		{
			name: "an empty declared list against a non-empty list",
			declared: { items: [] },
			returned: { items: [{ id: "leaked" }] },
		},
		{
			name: "a one-element declared list against a longer list",
			declared: { roles: ["viewer"] },
			returned: { roles: ["viewer", "admin"] },
		},
		{
			name: "a declared __proto__ field the response does not own",
			declared: JSON.parse('{ "__proto__": {} }'),
			returned: {},
		},
		{
			name: "a declared field named after an Object member",
			declared: { constructor: "declared" },
			returned: {},
		},
	])("fails on $name", async ({ declared, returned }) => {
		const bodyPact = parsePactDocument({
			consumer: { name: "TestConsumer" },
			provider: { name: "TestProvider" },
			interactions: [
				{
					description: "list",
					request: { method: "GET", path: "/items" },
					response: { status: 200, body: declared },
				},
			],
			metadata: { pactSpecification: { version: "3.0.0" } },
		});

		const report = await verifyPact(
			bodyPact,
			stubFrom("TestProvider", () => ({ status: 200, body: returned })),
		);
		expect(report.ok).toBe(false);
	});
});

describe("createMockProviderFromPact", () => {
	const mock = createMockProviderFromPact(
		parsePactDocument({
			consumer: { name: "TestConsumer" },
			provider: { name: "TestProvider" },
			interactions: [
				{
					description: "authorized list",
					request: {
						method: "GET",
						path: "/items",
						headers: { authorization: "Bearer fixture-token" },
					},
					response: { status: 200, body: { items: [] } },
				},
			],
			metadata: { pactSpecification: { version: "3.0.0" } },
		}),
	);

	it("does not match a request without a declared request header", () => {
		expect(mock.handle({ method: "GET", path: "/items" }).status).toBe(404);
	});

	it("matches declared request header names case-insensitively and values exactly", () => {
		const request = { method: "GET", path: "/items" } as const;
		expect(
			mock.handle({
				...request,
				headers: { Authorization: "Bearer fixture-token", accept: "*/*" },
			}).status,
		).toBe(200);
		expect(
			mock.handle({ ...request, headers: { Authorization: "Bearer other" } })
				.status,
		).toBe(404);
	});
});

it("prefers the first matching declared body and keeps the first bodyless fallback", () => {
	const request = { method: "POST", path: "/items" } as const;
	const provider = createMockProviderFromPact({
		...pact,
		interactions: [
			{ description: "fallback", request, response: { status: 200 } },
			{ description: "second fallback", request, response: { status: 201 } },
			{
				description: "specific",
				request: { ...request, body: { ids: [1] } },
				response: { status: 202 },
			},
			{
				description: "later match",
				request: { ...request, body: { ids: [1] } },
				response: { status: 203 },
			},
		],
	});
	expect(provider.handle(request)).toEqual({ status: 200 });
	expect(
		provider.handle({ ...request, body: { ids: [1], extra: true } }),
	).toEqual({ status: 202 });
	expect(provider.handle({ ...request, body: { ids: [1, 2] } })).toEqual({
		status: 200,
	});
	expect(provider.handle({ ...request, body: null })).toEqual({ status: 200 });
});
