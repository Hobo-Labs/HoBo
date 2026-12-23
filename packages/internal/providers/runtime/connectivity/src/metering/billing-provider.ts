import { createHash } from "node:crypto";
import type {
	BillingProvider,
	Invoice,
	ProviderChargeResult,
} from "@hobo/economics-billing";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type StringBag,
} from "@hobo/fleet-network/json";

export interface StripeBillingProviderOptions {
	readonly secretKey: string;
	readonly apiBase?: string;
	readonly fetchImpl?: typeof fetch;
}

interface StripeReply {
	readonly ok: boolean;
	readonly status: number;
	readonly body: JsonObject;
}

function metadataQuery(key: string, value: string): string {
	const escaped = value.replace(/["\\]/gu, "\\$&");
	return `metadata["${key}"]:"${escaped}"`;
}

function objectId(body: JsonObject, what: string): string {
	if (!isJsonString(body.id) || body.id === "")
		throw new Error(`stripe returned a ${what} without an id`);
	return body.id;
}

function stripeAmount({ currency, totalMinor }: Invoice): number | undefined {
	switch (currency) {
		case "ISK":
		case "UGX":
			return totalMinor * 100;
		case "MGA":
			return totalMinor % 100 === 0 ? totalMinor / 100 : undefined;
		default:
			return totalMinor;
	}
}

function refusal({ status, body }: StripeReply): ProviderChargeResult {
	const code = isJsonObject(body.error) ? body.error.code : undefined;
	return {
		status: "failed",
		failureCode:
			isJsonString(code) && /^[!-~]{1,200}$/u.test(code)
				? code
				: `http-${status}`,
	};
}

function chargeOf(intent: JsonObject): ProviderChargeResult {
	const externalId = objectId(intent, "payment intent");
	if (intent.status === "succeeded") return { status: "paid", externalId };
	if (intent.status === "canceled") return { status: "failed", externalId };
	return { status: "pending", externalId };
}

export function createStripeBillingProvider(
	options: StripeBillingProviderOptions,
): BillingProvider {
	const base = (options.apiBase ?? "https://api.stripe.com/v1").replace(
		/\/$/,
		"",
	);
	const fetchImpl = options.fetchImpl ?? fetch;

	async function send(path: string, init: RequestInit): Promise<StripeReply> {
		const response = await fetchImpl(`${base}${path}`, {
			...init,
			headers: {
				...init.headers,
				authorization: `Bearer ${options.secretKey}`,
			},
		});
		const body: unknown = await response.json().catch(() => undefined);
		return {
			ok: response.ok,
			status: response.status,
			body: isJsonObject(body) ? body : {},
		};
	}

	function create(path: string, idempotencyKey: string, fields: StringBag) {
		return send(path, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				"Idempotency-Key": idempotencyKey,
			},
			body: new URLSearchParams(fields).toString(),
		});
	}

	async function find(
		path: string,
		key: string,
		value: string,
	): Promise<readonly JsonObject[]> {
		const reply = await send(
			`${path}/search?${new URLSearchParams({ query: metadataQuery(key, value), limit: "100" })}`,
			{ method: "GET" },
		);
		if (!reply.ok || !Array.isArray(reply.body.data))
			throw new Error(`stripe search ${path} failed (${reply.status})`);
		return reply.body.data
			.filter(isJsonObject)
			.filter(
				({ metadata }) => isJsonObject(metadata) && metadata[key] === value,
			);
	}

	async function customerFor(tenantId: string): Promise<string> {
		const [existing] = await find("/customers", "tenant_id", tenantId);
		if (existing) return objectId(existing, "customer");
		const created = await create(
			"/customers",
			`hobo-customer:${createHash("sha256").update(tenantId).digest("hex")}`,
			{ "metadata[tenant_id]": tenantId },
		);
		if (!created.ok)
			throw new Error(`stripe customer creation failed (${created.status})`);
		return objectId(created.body, "customer");
	}

	return {
		providerId: "stripe",
		async charge(invoice) {
			const intents = await find(
				"/payment_intents",
				"invoice_id",
				invoice.invoiceId,
			);
			const open = intents.filter((intent) => intent.status !== "canceled");
			const current =
				open.find((intent) => intent.status === "succeeded") ?? open[0];
			if (current) return chargeOf(current);
			const replacement = intents.length > 0 ? `:${intents.length}` : "";
			const amount = stripeAmount(invoice);
			if (amount === undefined)
				return { status: "failed", failureCode: "amount-not-representable" };
			const customer = await customerFor(invoice.tenantId);
			const created = await create(
				"/payment_intents",
				`hobo-invoice:${invoice.invoiceId}${replacement}`,
				{
					amount: String(amount),
					currency: invoice.currency.toLowerCase(),
					customer,
					description: `HoBo usage ${invoice.periodId}`,
					"metadata[invoice_id]": invoice.invoiceId,
					"metadata[tenant_id]": invoice.tenantId,
					"metadata[period_id]": invoice.periodId,
				},
			);
			if (created.status === 400 || created.status === 402)
				return refusal(created);
			if (!created.ok)
				throw new Error(`stripe charge outcome unknown (${created.status})`);
			return chargeOf(created.body);
		},
	};
}
