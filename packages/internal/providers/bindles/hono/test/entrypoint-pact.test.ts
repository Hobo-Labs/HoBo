import { readFileSync } from "node:fs";
import type { JsonValue } from "@hobo/core/json";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { honoEntrypoint } from "../src/index.js";

type Interaction = {
	readonly description: string;
	readonly request: {
		readonly method: string;
		readonly path: string;
		readonly query?: Readonly<Record<string, string>>;
		readonly headers?: Readonly<Record<string, string>>;
		readonly body?: JsonValue;
	};
	readonly response: {
		readonly status: number;
		readonly headers: Readonly<Record<string, string>>;
		readonly body: JsonValue;
	};
};

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/hono-entrypoint.pact.json", import.meta.url),
		"utf8",
	),
);

const app = new Hono()
	.get("/hello", (c) => c.json({ ok: true, name: c.req.query("name") }))
	.post("/hello", async (c) => {
		c.header("x-request-id", c.req.header("x-request-id"));
		const { name } = await c.req.json();
		return c.json({ ok: true, name }, 201);
	})
	.notFound((c) => c.json({ ok: false }, 404));

it.each(pact.interactions)("$description", async ({ request, response }) => {
	const url = new URL(request.path, "http://component.local");
	url.search = new URLSearchParams(request.query).toString();
	const answered = await honoEntrypoint(app)()(
		new Request(url, {
			method: request.method,
			...(request.headers && { headers: request.headers }),
			body: JSON.stringify(request.body),
		}),
	);
	expect({
		status: answered.status,
		headers: Object.fromEntries(answered.headers),
		body: await answered.json(),
	}).toEqual(response);
});
