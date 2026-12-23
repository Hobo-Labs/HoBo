import { create, toJson } from "@bufbuild/protobuf";

import { checkOrderRequest } from "./_generated/cue/data_models/parse.js";
import {
	type OrderAccepted,
	OrderAcceptedSchema,
	ProductListSchema,
	ProductSchema,
} from "./_generated/shop_pb.js";

const catalog = create(ProductListSchema, {
	products: [
		create(ProductSchema, {
			sku: "mug-01",
			name: "HoBo camp mug",
			priceCents: 1400,
		}),
		create(ProductSchema, {
			sku: "tee-02",
			name: "HoBo bindle tee",
			priceCents: 2200,
		}),
	],
});

export function createShopApi() {
	const orders: OrderAccepted[] = [];
	const keyedOrders = new Map<string, OrderAccepted>();

	async function handle(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === "GET" && url.pathname === "/products") {
			return Response.json(toJson(ProductListSchema, catalog));
		}

		if (request.method === "POST" && url.pathname === "/orders") {
			const checked = checkOrderRequest(await request.json().catch(() => null));
			if (!checked.ok) {
				return Response.json(
					{ error: "order needs a sku and a whole quantity of at least 1" },
					{ status: 400 },
				);
			}
			const order = {
				sku: checked.value.sku.trim(),
				quantity: checked.value.quantity,
			};
			const key = request.headers.get("idempotency-key");
			if (key !== null && !/^[a-zA-Z0-9_-]{1,64}$/u.test(key)) {
				return Response.json(
					{ error: "invalid idempotency key" },
					{ status: 400 },
				);
			}
			const existing = key === null ? undefined : keyedOrders.get(key);
			if (existing) {
				if (
					existing.sku !== order.sku ||
					existing.quantity !== order.quantity
				) {
					return Response.json(
						{ error: "key already used for a different order" },
						{ status: 409 },
					);
				}
				return Response.json(toJson(OrderAcceptedSchema, existing), {
					status: 202,
				});
			}
			const accepted = create(OrderAcceptedSchema, {
				orderId: `order-${orders.length + 1}`,
				sku: order.sku,
				quantity: order.quantity,
			});
			orders.push(accepted);
			if (key !== null) keyedOrders.set(key, accepted);
			return Response.json(toJson(OrderAcceptedSchema, accepted), {
				status: 202,
			});
		}

		return Response.json({ error: "not found" }, { status: 404 });
	}

	return { handle, queuedOrders: () => orders.length };
}

export const shopApi = createShopApi().handle;
