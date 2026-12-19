/**
 * The invoice ledger and the two billing providers.
 *
 * This is money-adjacent code, so the properties that matter are the ones that
 * decide whether a tenant is charged once, twice, or not at all.
 *
 * **The ledger is written before the charge, not after.** A crash between the
 * two leaves a recorded invoice with no payment — recoverable. The other order
 * leaves a payment nobody has a record of.
 *
 * **The idempotency key is the invoice id.** A retried charge for the same
 * invoice must reach Stripe as the same request, or a network timeout on a
 * successful call turns into a double charge. That is why it is derived from
 * the invoice rather than generated per attempt.
 *
 * **Amounts are minor units, floored and clamped at zero.** Stripe rejects a
 * fractional amount and a negative one is a refund, which is not what this path
 * is for; a rounding rule that could go either way is a cent of drift per
 * invoice, forever.
 *
 * **A failed charge is a returned status, not a thrown error** — the invoice is
 * already on the ledger, so the caller needs the failure as data it can retry
 * against, not an exception that discards the context. `ensureCustomer` throws,
 * because there is no invoice to attach a failure to yet.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type HttpTransport, parseTenantId } from "@hobo/core";
import type { Invoice } from "@hobo/fleet-network";
import type { JsonObject } from "@hobo/fleet-network/json";
import {
	loadPactDirectory,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosFault,
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	fetchFromTransport,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { requirePact } from "../../contracts/helpers/pact-fetch.js";
import {
	createFileInvoiceLedger,
	createLedgerBillingProvider,
	createStripeBillingProvider,
	exportInvoiceStripeLines,
} from "../../src/metering/billing-provider.js";

const dir = () => mkdtempSync(join(tmpdir(), "hobo-billing-"));
const PACTS_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../contracts/pacts",
);

const line = (overrides: JsonObject = {}) => ({
	tenantId: "t1",
	eventType: "request",
	quantity: 10,
	unitPrice: 3,
	amount: 30,
	currency: "USD",
	periodStart: "2026-01-01",
	periodEnd: "2026-02-01",
	...overrides,
});

const invoice = (overrides: JsonObject = {}): Invoice =>
	// SAFETY: assertion required at this I/O or test boundary.
	({
		invoiceId: "inv-1",
		tenantId: "t1",
		currency: "USD",
		periodStart: "2026-01-01",
		periodEnd: "2026-02-01",
		lines: [line()],
		total: 30,
		closedAt: "2026-02-01T00:00:00.000Z",
		...overrides,
	}) as Invoice;

describe("the file invoice ledger", () => {
	it("creates its data directory", () => {
		// A ledger that failed on a missing directory would lose the first
		// invoice of every fresh install.
		const path = join(dir(), "nested", "deep");
		expect(() => createFileInvoiceLedger(path)).not.toThrow();
	});

	it("writes one JSON object per line", () => {
		// JSONL is what makes the file appendable and greppable; a JSON array
		// would have to be rewritten as a whole document to stay parseable.
		const ledger = createFileInvoiceLedger(dir());
		ledger.append(invoice());
		ledger.append(invoice({ invoiceId: "inv-2" }));
		const lines = readFileSync(ledger.path, "utf8").trim().split("\n");
		expect(lines).toHaveLength(2);
		expect(JSON.parse(String(lines[1])).invoiceId).toBe("inv-2");
	});

	it("names its file invoices.jsonl inside the directory it was given", () => {
		const path = dir();
		expect(createFileInvoiceLedger(path).path).toBe(
			join(path, "invoices.jsonl"),
		);
	});

	it("reloads what a previous process wrote", () => {
		// The ledger is the durable record; a restart that forgot it would let
		// the same invoice be charged again.
		const path = dir();
		createFileInvoiceLedger(path).append(invoice());
		expect(createFileInvoiceLedger(path).list()).toHaveLength(1);
	});

	it("keeps the good lines when one is corrupt", () => {
		// A half-written line from a crash must not make every earlier invoice
		// unreadable.
		const path = dir();
		writeFileSync(
			join(path, "invoices.jsonl"),
			`${JSON.stringify(invoice())}\n{not json\n${JSON.stringify(invoice({ invoiceId: "inv-3" }))}\n`,
		);
		const ledger = createFileInvoiceLedger(path);
		expect(ledger.list().map((i) => i.invoiceId)).toEqual(["inv-1", "inv-3"]);
	});

	it("ignores blank lines", () => {
		const path = dir();
		writeFileSync(
			join(path, "invoices.jsonl"),
			`\n${JSON.stringify(invoice())}\n\n`,
		);
		expect(createFileInvoiceLedger(path).list()).toHaveLength(1);
	});

	it("starts empty when there is no file yet", () => {
		expect(createFileInvoiceLedger(dir()).list()).toEqual([]);
	});

	it("filters by tenant", () => {
		const ledger = createFileInvoiceLedger(dir());
		ledger.append(invoice());
		ledger.append(invoice({ invoiceId: "inv-2", tenantId: "t2" }));
		// SAFETY: assertion required at this I/O or test boundary.
		expect(ledger.list("t1" as never).map((i) => i.invoiceId)).toEqual([
			"inv-1",
		]);
	});

	it("returns every tenant's invoices when none is named", () => {
		const ledger = createFileInvoiceLedger(dir());
		ledger.append(invoice());
		ledger.append(invoice({ invoiceId: "inv-2", tenantId: "t2" }));
		expect(ledger.list()).toHaveLength(2);
	});

	it("hands out a copy of the list, not its own array", () => {
		// A caller that pushed into the returned list would corrupt the ledger's
		// in-memory view and, on the next append, the file.
		const ledger = createFileInvoiceLedger(dir());
		ledger.append(invoice());
		// SAFETY: assertion required at this I/O or test boundary.
		(ledger.list() as Invoice[]).push(invoice({ invoiceId: "inv-x" }));
		expect(ledger.list()).toHaveLength(1);
	});

	it("looks an invoice up by id", () => {
		const ledger = createFileInvoiceLedger(dir());
		ledger.append(invoice());
		expect(ledger.get("inv-1")?.tenantId).toBe("t1");
	});

	it("reports null for an unknown invoice rather than undefined", () => {
		// `null` is a stated absence; `undefined` reads as "the lookup did not
		// run".
		expect(createFileInvoiceLedger(dir()).get("nope")).toBeNull();
	});
});

describe("the ledger-only provider", () => {
	it("identifies itself", () => {
		expect(
			createLedgerBillingProvider({ ledger: memoryLedger() }).providerId,
		).toBe("ledger");
	});

	it("records the invoice and says so", async () => {
		const ledger = memoryLedger();
		const result = await createLedgerBillingProvider({ ledger }).charge(
			invoice(),
		);
		expect(result.status).toBe("recorded");
		expect(ledger.list()).toHaveLength(1);
	});

	it("reports the invoice id as the external reference", async () => {
		// There is no PSP, so the invoice is its own external identity; a blank
		// one would leave the caller with nothing to reconcile against.
		const result = await createLedgerBillingProvider({
			ledger: memoryLedger(),
		}).charge(invoice());
		expect(result.externalId).toBe("inv-1");
	});

	it("never reports pending, since nothing is in flight", async () => {
		// "recorded" is an honest terminal state. Reporting "pending" would make
		// a caller wait for a settlement that is never coming.
		const result = await createLedgerBillingProvider({
			ledger: memoryLedger(),
		}).charge(invoice());
		expect(result.status).not.toBe("pending");
	});

	it("derives a customer id from the tenant", async () => {
		const provider = createLedgerBillingProvider({ ledger: memoryLedger() });
		expect(
			// SAFETY: assertion required at this I/O or test boundary.
			await provider.ensureCustomer?.({ tenantId: "t1" as never }),
		).toEqual({ customerId: "cust_t1" });
	});

	it("builds its own file ledger under a named data directory", () => {
		const provider = createLedgerBillingProvider({ dataDir: dir() });
		expect(provider.ledger.path).toContain("invoices.jsonl");
	});
});

describe("the Stripe-shaped provider", () => {
	const TENANT = parseTenantId("acme");
	const DECLINED_TOTAL = 99_999_999;
	let pact: PactDocument;
	const opened: {
		world: PactWorld;
		chaos: ChaosTransport;
		faults: number;
	}[] = [];

	beforeAll(async () => {
		pact = requirePact(await loadPactDirectory(PACTS_DIR), "StripeBillingApi");
	});

	afterEach(() => {
		for (const { world, chaos, faults } of opened.splice(0)) {
			expect(world.countUnmatched()).toBe(0);
			expect(world.fidelityViolations()).toEqual([]);
			expect(chaos.fired).toHaveLength(faults);
		}
	});

	const decodeFormBodies =
		(inner: HttpTransport): HttpTransport =>
		(request) => {
			const contentType = new Headers(request.headers).get("content-type");
			if (
				request.body === undefined ||
				contentType !== "application/x-www-form-urlencoded"
			) {
				return inner(request);
			}
			return inner({
				...request,
				body: JSON.stringify(
					Object.fromEntries(new URLSearchParams(request.body)),
				),
			});
		};

	const substituting =
		(
			world: PactWorld,
			substitutes: Readonly<Record<number, string>>,
		): HttpTransport =>
		async (request) => {
			const substitute = substitutes[world.calls.length];
			const served = await world.transport(request);
			if (substitute === undefined) return served;
			return { status: 500, headers: {}, body: substitute };
		};

	function stripe(
		options: Partial<Parameters<typeof createStripeBillingProvider>[0]> = {},
		faults: readonly ChaosInjection[] = [],
		serverErrorBodies: Readonly<Record<number, string>> = {},
	) {
		const world = pactBackedTransport(pact);
		const chaos = chaosTransport(
			decodeFormBodies(substituting(world, serverErrorBodies)),
			faults,
		);
		opened.push({ world, chaos, faults: faults.length });
		return {
			world,
			get calls() {
				return chaos.calls;
			},
			headers: (i: number) => new Headers(chaos.calls[i]?.headers),
			fields: (i: number) =>
				Object.fromEntries(new URLSearchParams(chaos.calls[i]?.body ?? "")),
			provider: createStripeBillingProvider({
				secretKey: "sk_test_secret",
				fetchImpl: fetchFromTransport(chaos.transport),
				...options,
			}),
		};
	}

	const tenantInvoice = (overrides: JsonObject = {}) =>
		invoice({ tenantId: TENANT, ...overrides });

	it("identifies itself", () => {
		expect(stripe().provider.providerId).toBe("stripe");
	});

	it("addresses the live API by default", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.calls[0]?.url).toBe("https://api.stripe.com/v1/customers");
	});

	it("honours an override base without doubling its slash", async () => {
		const s = stripe({ apiBase: "https://stripe.mock/v1/" });
		await s.provider.charge(tenantInvoice());
		expect(s.calls[0]?.url).toBe("https://stripe.mock/v1/customers");
	});

	it("authenticates with the secret key as a bearer token", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.headers(0).get("authorization")).toBe("Bearer sk_test_secret");
	});

	it("posts form-encoded fields, as the Stripe REST API requires", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.headers(0).get("content-type")).toBe(
			"application/x-www-form-urlencoded",
		);
		expect(s.calls[0]?.body).toBe("metadata%5Btenant_id%5D=acme");
	});

	it("records the invoice on the ledger before calling out", async () => {
		const ledger = memoryLedger();
		const s = stripe({ ledger });
		await s.provider.charge(tenantInvoice());
		expect(ledger.list()).toHaveLength(1);
	});

	it("works with no ledger at all", async () => {
		expect((await stripe().provider.charge(tenantInvoice())).status).toBe(
			"pending",
		);
	});

	it("upserts the customer before creating the intent", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.world.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"POST /v1/customers",
			"POST /v1/payment_intents",
		]);
	});

	it("attaches the resolved customer to the intent", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.fields(1).customer).toBe("cus_pact_1");
	});

	it("tags the customer with the tenant it belongs to", async () => {
		const s = stripe();
		await s.provider.ensureCustomer?.({ tenantId: TENANT });
		expect(s.fields(0)["metadata[tenant_id]"]).toBe("acme");
	});

	it("sends an email and name only when it has them", async () => {
		const s = stripe();
		await s.provider.ensureCustomer?.({ tenantId: TENANT });
		expect(s.fields(0)).not.toHaveProperty("email");
		expect(s.fields(0)).not.toHaveProperty("name");
		await s.provider.ensureCustomer?.({
			tenantId: TENANT,
			email: "a@example.com",
			name: "Acme",
		});
		expect(s.fields(1).email).toBe("a@example.com");
		expect(s.fields(1).name).toBe("Acme");
	});

	it.each<[string, ChaosFault, number]>([
		["a 429 refusal", "rate-limited", 429],
		["a 500", "server-error", 500],
	])(
		"throws when the customer upsert answers %s",
		async (_label, fault, status) => {
			const s = stripe({}, [{ at: 0, fault }]);
			await expect(
				s.provider.ensureCustomer?.({ tenantId: TENANT }),
			).rejects.toThrow(
				new RegExp(`stripe ensureCustomer failed \\(${status}\\)`, "u"),
			);
		},
	);

	it("throws rather than charging when the customer upsert cannot connect", async () => {
		const s = stripe({}, [{ at: 0, fault: "network-error" }]);
		await expect(s.provider.charge(tenantInvoice())).rejects.toThrow();
		expect(s.calls).toHaveLength(1);
	});

	it("bounds the error body it quotes", async () => {
		const s = stripe({}, [], {
			0: JSON.stringify({ detail: "x".repeat(4000) }),
		});
		const error = await s.provider
			.ensureCustomer?.({ tenantId: TENANT })
			.catch((error: Error) => error);
		expect(error instanceof Error ? error.message.length : 0).toBeLessThan(400);
	});

	it("uses the invoice id as the idempotency key", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.headers(1).get("idempotency-key")).toBe("inv-1");
	});

	it("sends the amount in minor units", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice({ total: 1234 }));
		expect(s.fields(1).amount).toBe("1234");
	});

	it("floors a fractional total rather than letting Stripe reject it", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice({ total: 10.9 }));
		expect(s.fields(1).amount).toBe("10");
	});

	it("clamps a negative total to zero rather than issuing a refund", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice({ total: -500 }));
		expect(s.fields(1).amount).toBe("0");
	});

	it("lowercases the currency, as Stripe requires", async () => {
		const s = stripe();
		const result = await s.provider.charge(tenantInvoice({ currency: "EUR" }));
		expect(s.fields(1).currency).toBe("eur");
		expect(result.externalId).toBe("pi_pact_eur_1");
	});

	it("falls back to the provider currency when the invoice names none", async () => {
		const s = stripe({ currency: "EUR" });
		await s.provider.charge(tenantInvoice({ currency: "" }));
		expect(s.fields(1).currency).toBe("eur");
	});

	it("falls back to usd when nothing names a currency", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice({ currency: "" }));
		expect(s.fields(1).currency).toBe("usd");
	});

	it("carries the billing period in the intent's metadata", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.fields(1)["metadata[period_start]"]).toBe("2026-01-01");
		expect(s.fields(1)["metadata[period_end]"]).toBe("2026-02-01");
	});

	it("creates the intent unconfirmed", async () => {
		const s = stripe();
		await s.provider.charge(tenantInvoice());
		expect(s.fields(1).confirm).toBe("false");
	});

	it("reports a created intent as pending, not paid", async () => {
		const s = stripe();
		const result = await s.provider.charge(tenantInvoice());
		expect(result.status).toBe("pending");
		expect(result.externalId).toBe("pi_pact_1");
	});

	it("returns a failure as data rather than throwing", async () => {
		const s = stripe();
		const result = await s.provider.charge(
			tenantInvoice({ total: DECLINED_TOTAL }),
		);
		expect(result.status).toBe("failed");
		expect(result.message).toContain("402");
		expect(JSON.stringify(result.raw)).toContain("card_declined");
	});

	it.each<[string, ChaosFault]>([
		["a 429 refusal", "rate-limited"],
		["a 500", "server-error"],
	])("returns %s on the intent as a failed charge", async (_label, fault) => {
		const s = stripe({}, [{ at: 1, fault }]);
		const result = await s.provider.charge(tenantInvoice());
		expect(result.status).toBe("failed");
	});

	it("keeps the raw provider response on success too", async () => {
		const s = stripe();
		expect((await s.provider.charge(tenantInvoice())).raw).toMatchObject({
			id: "pi_pact_1",
			object: "payment_intent",
		});
	});

	it("survives a response body that is not JSON", async () => {
		const s = stripe({}, [{ at: 1, fault: "malformed-body" }]);
		await expect(s.provider.charge(tenantInvoice())).resolves.toHaveProperty(
			"status",
		);
	});
});

describe("exportInvoiceStripeLines", () => {
	it("lowercases the invoice currency", () => {
		expect(
			exportInvoiceStripeLines(invoice({ currency: "USD" })).currency,
		).toBe("usd");
	});

	it("carries the tenant as customer metadata", () => {
		expect(
			exportInvoiceStripeLines(invoice()).customer_metadata.tenant_id,
		).toBe("t1");
	});

	it("emits one line per invoice line", () => {
		const exported = exportInvoiceStripeLines(
			invoice({ lines: [line(), line({ eventType: "egress" })] }),
		);
		expect(exported.lines).toHaveLength(2);
	});

	it("describes a line by its event type and quantity", () => {
		// This string is what a human sees on the statement; a bare event type
		// would not say how much of it was billed.
		expect(exportInvoiceStripeLines(invoice()).lines[0]?.description).toBe(
			"request x 10",
		);
	});

	it("keeps the line amount as-is", () => {
		// The aggregator already computed it in minor units; recomputing here
		// would give two answers to one question.
		expect(exportInvoiceStripeLines(invoice()).lines[0]?.amount).toBe(30);
	});

	it("lowercases a per-line currency independently of the invoice", () => {
		const exported = exportInvoiceStripeLines(
			invoice({ lines: [line({ currency: "EUR" })] }),
		);
		expect(exported.lines[0]?.currency).toBe("eur");
	});

	it("carries the unit price and period as metadata strings", () => {
		// Stripe metadata values are strings; a number would be coerced at the
		// wire and read back as one anyway.
		const metadata = exportInvoiceStripeLines(invoice()).lines[0]?.metadata;
		expect(metadata).toMatchObject({
			event_type: "request",
			quantity: "10",
			unit_price: "3",
			period_start: "2026-01-01",
		});
	});

	it("exports an invoice with no lines rather than refusing it", () => {
		// A zero-usage period is a normal invoice.
		expect(
			exportInvoiceStripeLines(invoice({ lines: [], total: 0 })).lines,
		).toEqual([]);
	});
});

/** An in-memory ledger, so provider tests do not touch the filesystem. */
function memoryLedger() {
	const rows: Invoice[] = [];
	return {
		path: ":memory:",
		append: (inv: Invoice) => {
			rows.push(inv);
		},
		list: (tenantId?: string) =>
			tenantId ? rows.filter((r) => r.tenantId === tenantId) : [...rows],
		get: (invoiceId: string) =>
			rows.find((r) => r.invoiceId === invoiceId) ?? null,
	};
}
