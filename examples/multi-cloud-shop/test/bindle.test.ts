import { readFile } from "node:fs/promises";

import { collectBindleManifest } from "@hobo/bindles";
import { targetFromBindleDefinition } from "@hobo/commands";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createShopApi, shopApi } from "../src/api.js";
import definition from "../src/bindle.js";
import { storefront } from "../src/webapp.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("multi-cloud-shop", () => {
	it("wires storefront -> api -> {products kv, orders queue}", () => {
		expect(Object.keys(definition.resources)).toEqual([
			"products",
			"orders",
			"api",
			"web",
		]);
		expect(definition.edges).toEqual(
			expect.arrayContaining([
				{ from: "api", to: "products" },
				{ from: "api", to: "orders" },
				{ from: "web", to: "api" },
			]),
		);
	});

	it("stays provider-neutral: provider selection belongs on a Yard", () => {
		for (const resource of Object.values(definition.resources)) {
			for (const annotation of resource.annotations) {
				expect(annotation.provider).toBe("hobo");
			}
		}
	});

	it("serves the catalog from the bound api entrypoint, pinned by the pact", async () => {
		const boundApi = definition.entrypoint("api");
		expect(boundApi).toBeTypeOf("function");

		const fetch = boundApi?.() as typeof shopApi;
		const response = await fetch(
			new Request("http://multi-cloud-shop.test/products"),
		);
		expect(response.status).toBe(200);

		const pact = JSON.parse(
			await readFile(
				new URL("../contracts/pacts/web-to-api.pact.json", import.meta.url),
				"utf8",
			),
		) as {
			interactions: { response: { body: unknown } }[];
		};
		expect(await response.json()).toEqual(pact.interactions[0]?.response.body);
	});

	it("accepts a parsed order and refuses an unparsable one", async () => {
		const accepted = await shopApi(
			new Request("http://multi-cloud-shop.test/orders", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sku: "mug-01", quantity: 2 }),
			}),
		);
		expect(accepted.status).toBe(202);
		expect(await accepted.json()).toMatchObject({
			sku: "mug-01",
			quantity: 2,
		});

		const refused = await shopApi(
			new Request("http://multi-cloud-shop.test/orders", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ sku: "", quantity: 0 }),
			}),
		);
		expect(refused.status).toBe(400);
	});

	it("queues one fixture order across matching retries and refuses a changed order", async () => {
		const shop = createShopApi();
		const order = (quantity: number) =>
			shop.handle(
				new Request("http://multi-cloud-shop.test/orders", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"idempotency-key": "demo-order",
					},
					body: JSON.stringify({ sku: "mug-01", quantity }),
				}),
			);
		const [first, retry] = await Promise.all([order(1), order(1)]);
		expect(first.status).toBe(202);
		expect(retry.status).toBe(202);
		expect(await retry.json()).toEqual(await first.json());
		expect((await order(2)).status).toBe(409);
		expect(shop.queuedOrders()).toBe(1);
		expect(createShopApi().queuedOrders()).toBe(0);
	});

	it("lists products, keeps one order across a retry and starts empty after a restart", async () => {
		for (const run of ["first", "after restart"]) {
			const shop = createShopApi();
			vi.stubEnv("services__api__http__0", "http://multi-cloud-shop.test/api");
			vi.stubGlobal("fetch", (url: URL, init?: RequestInit) =>
				shop.handle(
					new Request(new URL(url.pathname.replace("/api", ""), url), init),
				),
			);
			const visit = (path: string, form?: Record<string, string>) =>
				storefront(
					new Request(`http://multi-cloud-shop.test${path}`, {
						method: form ? "POST" : "GET",
						body: form ? new URLSearchParams(form) : null,
					}),
				);
			const catalog = await (await visit("/")).text();
			expect(catalog, run).toContain("HoBo camp mug, $14.00");
			expect(catalog, run).toContain(
				'data-testid="execution-mode">Local fixture',
			);
			const key = catalog.match(/name="key" value="([^"]+)"/u)?.[1] ?? "";
			const order = { sku: "mug-01", quantity: "1", key };
			for (const attempt of ["order", "retry"]) {
				expect(await (await visit("/orders", order)).text(), attempt).toContain(
					"Queued order-1: 1 × mug-01",
				);
			}
			expect(shop.queuedOrders(), run).toBe(1);
			expect((await visit("/checkout")).status, run).toBe(404);
		}
	});

	it("compiles deterministically through run-to-collect (provider-agnostic manifest)", () => {
		const first = collectBindleManifest(targetFromBindleDefinition(definition));
		const second = collectBindleManifest(
			targetFromBindleDefinition(definition),
		);

		expect(first.bindleId).toBe("multi-cloud-shop");
		expect(first.resources).toEqual(["api", "orders", "products", "web"]);
		expect(second.manifestHash).toBe(first.manifestHash);
		expect(second.manifest).toEqual(first.manifest);
	});
});
