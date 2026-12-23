import {
	parseOrderAccepted,
	parseProductList,
} from "./_generated/cue/data_models/parse.js";

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function page(body: string, status = 200): Response {
	return new Response(
		`<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<meta name="viewport" content="width=device-width" />
		<title>multi-cloud-shop</title>
	</head>
	<body>
		<h1>multi-cloud-shop</h1>
		<p data-testid="execution-mode">Local fixture: fake orders, no payment or shipping</p>
		${body}
	</body>
</html>
`,
		{ status, headers: { "content-type": "text/html; charset=utf-8" } },
	);
}

function apiUrl(path: string): URL {
	const base = process.env.services__api__http__0;
	if (!base) {
		throw new Error(
			"services__api__http__0 missing — camp must inject discovery",
		);
	}
	return new URL(path, base.endsWith("/") ? base : `${base}/`);
}

async function catalogPage(): Promise<Response> {
	const response = await fetch(apiUrl("products"));
	const { products = [] } = parseProductList(await response.json());
	const items = products.map(
		({ sku, name, priceCents }) => `<li>
			<form method="post" action="/orders">
				${escapeHtml(name)}, $${(priceCents / 100).toFixed(2)}
				<input type="hidden" name="sku" value="${escapeHtml(sku)}" />
				<input type="hidden" name="key" value="${crypto.randomUUID()}" />
				<label>Quantity <input type="number" name="quantity" value="1" min="1" max="99" required /></label>
				<button>Queue fake order</button>
			</form>
		</li>`,
	);
	return page(`<ul>${items.join("")}</ul>`);
}

async function placeOrder(request: Request): Promise<Response> {
	const form = new URLSearchParams(await request.text());
	const key = form.get("key") ?? "";
	const response = await fetch(apiUrl("orders"), {
		method: "POST",
		headers: { "content-type": "application/json", "idempotency-key": key },
		body: JSON.stringify({
			sku: form.get("sku"),
			quantity: Number(form.get("quantity")),
		}),
	});
	if (response.status === 409) {
		return page(
			`<p role="alert">That order was already queued with different contents.</p>
		<p><a href="/">Back to the catalog</a></p>`,
			409,
		);
	}
	if (!response.ok) {
		return page(
			`<p role="alert">Check the order and try again.</p>
		<p><a href="/">Back to the catalog</a></p>`,
			400,
		);
	}
	const { orderId, sku, quantity } = parseOrderAccepted(await response.json());
	return page(`<p data-testid="order">Queued ${escapeHtml(orderId)}: ${quantity} × ${escapeHtml(sku)}</p>
		<form method="post" action="/orders">
			<input type="hidden" name="sku" value="${escapeHtml(sku)}" />
			<input type="hidden" name="key" value="${escapeHtml(key)}" />
			<label>Quantity <input type="number" name="quantity" value="${quantity}" min="1" max="99" required /></label>
			<button>Retry the same order</button>
		</form>
		<p><a href="/">Back to the catalog</a></p>`);
}

export async function storefront(request: Request): Promise<Response> {
	const { pathname } = new URL(request.url);
	if (["GET", "HEAD"].includes(request.method) && pathname === "/") {
		return catalogPage();
	}
	if (request.method === "POST" && pathname === "/orders") {
		return placeOrder(request);
	}
	return page(
		`<p role="alert">Page not found.</p>
		<p><a href="/">Back to the catalog</a></p>`,
		404,
	);
}
