import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pact } from "@pact-foundation/pact";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { createShopApi } from "../../src/api.js";
import { storefront } from "../../src/webapp.js";

const ONE_MUG = { sku: "mug-01", quantity: 1 };
const QUEUED = "one mug is queued as order-1 under key demo-order";

const exchanges = [
	{
		name: "queue a fake order",
		state: "no order is queued",
		order: ONE_MUG,
		status: 202,
		returns: { orderId: "order-1", ...ONE_MUG },
		pageStatus: 200,
	},
	{
		name: "retry a queued order",
		state: QUEUED,
		order: ONE_MUG,
		status: 202,
		returns: { orderId: "order-1", ...ONE_MUG },
		pageStatus: 200,
	},
	{
		name: "refuse different contents under a used key",
		state: QUEUED,
		order: { sku: "mug-01", quantity: 2 },
		status: 409,
		returns: { error: "key already used for a different order" },
		pageStatus: 409,
	},
	{
		name: "refuse an empty order",
		state: "no order is queued",
		order: { sku: "mug-01", quantity: 0 },
		status: 400,
		returns: { error: "order needs a sku and a whole quantity of at least 1" },
		pageStatus: 400,
	},
	{
		name: "refuse a quantity beyond uint32",
		state: "no order is queued",
		order: { sku: "mug-01", quantity: 5_000_000_000 },
		status: 400,
		returns: { error: "order needs a sku and a whole quantity of at least 1" },
		pageStatus: 400,
	},
];

describe("storefront-to-api order contract", () => {
	let dir = "";
	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "shop-pact-"));
	});
	afterAll(() => rm(dir, { recursive: true, force: true }));
	afterEach(() => vi.unstubAllEnvs());

	it.each(exchanges)("consumer: $name", async (exchange) => {
		await new Pact({
			consumer: "MultiCloudShopWeb",
			provider: "MultiCloudShopApi",
			dir,
			logLevel: "error",
		})
			.addInteraction()
			.given(exchange.state)
			.uponReceiving(exchange.name)
			.withRequest("POST", "/orders", (request) => {
				request
					.headers({ "idempotency-key": "demo-order" })
					.jsonBody(exchange.order);
			})
			.willRespondWith(exchange.status, (response) => {
				response.jsonBody(exchange.returns);
			})
			.executeTest(async ({ url }) => {
				vi.stubEnv("services__api__http__0", url);
				const page = await storefront(
					new Request("http://multi-cloud-shop.test/orders", {
						method: "POST",
						body: new URLSearchParams({
							sku: exchange.order.sku,
							quantity: String(exchange.order.quantity),
							key: "demo-order",
						}),
					}),
				);
				expect(page.status).toBe(exchange.pageStatus);
			});
	});

	it("provider: answers every generated interaction", async () => {
		const [file = ""] = await readdir(dir);
		const pact = JSON.parse(await readFile(join(dir, file), "utf8"));
		expect(pact.interactions).toHaveLength(exchanges.length);
		for (const {
			description,
			providerStates,
			request,
			response,
		} of pact.interactions) {
			const shop = createShopApi();
			const send = (order: typeof ONE_MUG) =>
				shop.handle(
					new Request(`http://multi-cloud-shop.test${request.path}`, {
						method: request.method,
						headers: {
							"idempotency-key": request.headers["idempotency-key"][0],
						},
						body: JSON.stringify(order),
					}),
				);
			if (providerStates[0].name === QUEUED) await send(ONE_MUG);
			const actual = await send(request.body.content);
			expect(actual.status, description).toBe(response.status);
			expect(await actual.json(), description).toEqual(response.body.content);
		}
	});
});
