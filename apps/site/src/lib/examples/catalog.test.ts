import { describe, expect, it } from "vitest";

import { loadExamplesCatalog } from "./catalog.js";
import { parseExamplesCatalog } from "./catalog-contract.js";

describe("Examples catalog", () => {
	it("loads the two try-site examples from their repository folders", async () => {
		const catalog = await loadExamplesCatalog();

		expect(catalog.map((example) => example.id)).toEqual([
			"hello-world",
			"todo-api",
		]);
		expect(catalog[0]).toMatchObject({
			entry: "app.ts",
			sourcePath: "examples/try-site/apps/hello-world/app.ts",
			ui: "hello",
		});
		expect(catalog[0]?.source).toContain("bindle(");
		expect(catalog[0]?.source).toContain("b.web()");
		expect(catalog[0]?.source).not.toContain("@trainable");
		expect(catalog[0]?.source).toContain("export const runtime");
		expect(catalog[0]?.source).not.toContain("handlers.txt");
		expect(catalog[0]?.handlersSource).toContain("greet");
		expect(catalog[0]?.handlersSource).toContain("Hello World!");
		expect(catalog[0]?.runtime).toMatchObject({
			schemaVersion: "hobo.try-runtime/v1",
			resources: {},
		});
		expect(catalog[0]?.runtime.routes).toEqual([
			{ method: "GET", path: "/health", action: "health" },
			{ method: "POST", path: "/api/greet", action: "greet" },
		]);
		const todos = catalog.find(({ id }) => id === "todo-api");
		expect(todos?.source).toContain("@trainable");
		expect(todos?.source).toContain("b.web(Todos)");
		expect(todos?.source).not.toContain("export const runtime");
		expect(todos?.handlersSource).toBe("");
		expect(todos?.runtime.resources).toEqual({
			todos: { kind: "kv", initial: [] },
		});
		expect(todos?.runtime.routes).toEqual([
			{ method: "GET", path: "/health", action: "health" },
			{ method: "GET", path: "/api/todos", action: "list", resource: "todos" },
			{
				method: "POST",
				path: "/api/todos",
				action: "create",
				resource: "todos",
			},
			{
				method: "PATCH",
				path: "/api/todos/:id",
				action: "toggle",
				resource: "todos",
			},
		]);
	}, 60_000);

	it("fails closed when the browser catalog has a malformed nested contract", async () => {
		const catalog = JSON.parse(JSON.stringify(await loadExamplesCatalog()));
		expect(parseExamplesCatalog(catalog)).toHaveLength(2);
		catalog[0].runtime.routes[0].action = "execute-arbitrary-code";

		expect(() => parseExamplesCatalog(catalog)).toThrow(/action is invalid/);
	}, 60_000);

	it("keeps policy layers sparse and provider selection on individual Yards", async () => {
		const catalog = await loadExamplesCatalog();
		const hello = catalog.find(({ id }) => id === "hello-world");
		const todos = catalog.find(({ id }) => id === "todo-api");

		expect(hello?.appPolicy).toEqual({});
		expect(hello?.topology.allowedYardIds).toBeNull();
		expect(hello?.deploymentPolicy).toEqual({});
		expect(todos?.appPolicy).toEqual({});
		expect(todos?.topology.allowedYardIds).toBeNull();
		expect(
			new Set(hello?.topology.yards.map(({ providerId }) => providerId)).size,
		).toBe(hello?.topology.yards.length);
	}, 60_000);
});
