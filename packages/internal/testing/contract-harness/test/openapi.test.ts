import { describe, expect, it } from "vitest";
import type { JsonValue } from "../src/json.js";
import { openApiPactFailures, pinOpenApiOperations } from "../src/openapi.js";
import { type PactInteraction, parsePactDocument } from "../src/pact.js";

const document = {
	openapi: "3.0.3",
	info: { title: "Fixture API", version: "1" },
	paths: {
		"/items/{itemId}": {
			parameters: [{ $ref: "#/components/parameters/Verbose" }],
			get: {
				parameters: [
					{ name: "itemId", in: "path", required: true },
					{ name: "view", in: "query", required: true },
				],
				responses: {
					"200": {
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/ItemEnvelope" },
							},
						},
					},
					"404": {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: { message: { type: "string" } },
									required: ["message"],
								},
							},
						},
					},
				},
			},
			patch: {
				requestBody: {
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: { name: { type: "string" } },
								required: ["name"],
								additionalProperties: false,
							},
						},
					},
				},
				responses: {
					"200": {
						content: {
							"application/json": {
								schema: {
									anyOf: [
										{ $ref: "#/components/schemas/ItemEnvelope" },
										{
											type: "object",
											properties: {
												approval: { type: "object", properties: {} },
											},
											required: ["approval"],
											additionalProperties: false,
										},
									],
								},
							},
						},
					},
				},
			},
		},
		"/items/latest": {
			get: { responses: { "200": {} } },
		},
		"/unused": { get: { responses: { "200": {} } } },
	},
	components: {
		parameters: {
			Verbose: { name: "verbose", in: "query", required: false },
		},
		schemas: {
			ItemEnvelope: {
				type: "object",
				properties: { item: { $ref: "#/components/schemas/Item" } },
				required: ["item"],
				additionalProperties: false,
			},
			Item: {
				type: "object",
				properties: {
					id: { type: "string", example: "item-7" },
					example: { type: "string" },
					size: { type: "integer" },
					kind: { type: "string", enum: ["small", "large"] },
					note: { type: "string", nullable: true },
				},
				required: ["id", "size"],
				additionalProperties: false,
			},
			Orphan: { type: "string" },
		},
	},
};

function pactOf(...interactions: PactInteraction[]) {
	return parsePactDocument({
		consumer: { name: "Consumer" },
		provider: { name: "FixtureApi" },
		interactions,
		metadata: { pactSpecification: { version: "3.0.0" } },
	});
}

function reading(
	body: JsonValue | undefined,
	options: Readonly<{ path?: string; status?: number }> = {},
): PactInteraction {
	return {
		description: "read an item",
		request: { method: "GET", path: options.path ?? "/items/a?view=full" },
		response: { status: options.status ?? 200, body },
	};
}

function reasons(...interactions: PactInteraction[]): readonly string[] {
	return openApiPactFailures(pactOf(...interactions), document).map(
		(failure) => failure.reason,
	);
}

describe("openApiPactFailures", () => {
	it("accepts an interaction whose request and response the document describes", () => {
		expect(
			reasons(
				reading({ item: { id: "a", size: 1, kind: "small", note: null } }),
				{
					description: "rename an item",
					request: { method: "PATCH", path: "/items/a", body: { name: "b" } },
					response: { status: 200, body: { approval: {} } },
				},
			),
		).toEqual([]);
	});

	it("reports a path or method the document does not describe", () => {
		expect(
			reasons(reading({}, { path: "/things/a" }), {
				description: "delete",
				request: { method: "DELETE", path: "/items/a" },
				response: { status: 204 },
			}),
		).toEqual([
			"GET /things/a is not a documented operation",
			"DELETE /items/a is not a documented operation",
		]);
	});

	it("matches a literal segment before a templated one", () => {
		expect(reasons(reading({ any: true }, { path: "/items/latest" }))).toEqual([
			"GET /items/latest documents no JSON body for its 200 response",
		]);
	});

	it("reports a status the operation does not document", () => {
		expect(reasons(reading(undefined, { status: 429 }))).toEqual([
			"GET /items/{itemId} documents no 429 response",
		]);
	});

	it("reports query parameters the operation does not declare or requires", () => {
		expect(
			reasons(
				reading(
					{ item: { id: "a", size: 1 } },
					{ path: "/items/a?verbose=1&page=2" },
				),
			),
		).toEqual([
			"GET /items/{itemId} documents no query parameter page",
			"GET /items/{itemId} requires query parameter view",
		]);
	});

	it("reports undocumented, missing and mistyped fields in a response body", () => {
		expect(
			reasons(
				reading({
					item: { id: 1, kind: "medium", note: null, colour: "red" },
				}),
			),
		).toEqual([
			"200 response body $.item.size is required but missing",
			"200 response body $.item.id is number, not string",
			"200 response body $.item.kind is not one of the documented values",
			"200 response body $.item.colour is not documented",
		]);
	});

	it("reports a null where the schema does not allow one", () => {
		expect(reasons(reading({ item: { id: null, size: 1 } }))).toEqual([
			"200 response body $.item.id is null, which the schema does not allow",
		]);
	});

	it("explains an anyOf mismatch by the branch the body resembles", () => {
		expect(
			reasons({
				description: "rename an item",
				request: { method: "PATCH", path: "/items/a", body: { name: "b" } },
				response: {
					status: 200,
					body: { item: { id: "a", size: 1, path: "/" } },
				},
			}),
		).toEqual(["200 response body $.item.path is not documented"]);
	});

	it("checks a request body against the documented request schema", () => {
		expect(
			reasons({
				description: "rename an item",
				request: { method: "PATCH", path: "/items/a", body: { title: "b" } },
				response: { status: 200, body: { approval: {} } },
			}),
		).toEqual([
			"request body $.name is required but missing",
			"request body $.title is not documented",
		]);
	});
});

describe("pinOpenApiOperations", () => {
	it("keeps the operations a pact uses, the components they reference and the pin, without examples", () => {
		const pinned = pinOpenApiOperations(
			document,
			[pactOf(reading({ item: { id: "a", size: 1 } }))],
			{
				url: "https://api.example.test/openapi.json",
				retrievedAt: "2026-12-19",
				sha256: "0".repeat(64),
			},
		);
		expect(Object.keys(pinned.paths ?? {})).toEqual(["/items/{itemId}"]);
		expect(pinned).toMatchObject({
			info: {
				"x-hobo-pin": { retrievedAt: "2026-12-19" },
			},
			paths: {
				"/items/{itemId}": {
					get: {},
					parameters: [{ $ref: "#/components/parameters/Verbose" }],
				},
			},
			components: {
				parameters: { Verbose: {} },
				schemas: { ItemEnvelope: {}, Item: {} },
			},
		});
		expect(JSON.stringify(pinned)).not.toMatch(/patch|Orphan|unused|item-7/);
		expect(pinned).toMatchObject({
			components: { schemas: { Item: { properties: { example: {} } } } },
		});
		expect(
			openApiPactFailures(
				pactOf(reading({ item: { id: "a", size: 1 } })),
				pinned,
			),
		).toEqual([]);
	});
});
