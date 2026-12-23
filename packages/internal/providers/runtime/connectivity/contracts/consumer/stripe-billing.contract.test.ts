import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpTransport } from "@hobo/core";
import type { Invoice } from "@hobo/economics-billing";
import {
	loadPactDirectory,
	type PactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	fetchFromTransport,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createStripeBillingProvider } from "../../src/metering/billing-provider.js";
import { requirePact } from "../helpers/pact-fetch.js";

const pactsDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../pacts",
);
const FORM = "application/x-www-form-urlencoded";

function invoice(overrides: Partial<Invoice> = {}): Invoice {
	return {
		invoiceId: "inv_new",
		tenantId: "acme",
		periodId: "2026-10",
		currency: "USD",
		lines: [],
		totalMinor: 2500,
		closedAt: "2026-11-01T00:00:00Z",
		...overrides,
	};
}

describe("StripeBillingApi consumer contract", () => {
	let pact: PactDocument;
	const opened: {
		readonly world: PactWorld;
		readonly chaos: ChaosTransport;
		readonly faults: number;
	}[] = [];

	beforeAll(async () => {
		pact = requirePact(await loadPactDirectory(pactsDir), "StripeBillingApi");
	});

	afterEach(() => {
		for (const { world, chaos, faults } of opened.splice(0)) {
			expect(world.countUnmatched()).toBe(0);
			expect(world.fidelityViolations()).toEqual([]);
			expect(chaos.fired).toHaveLength(faults);
		}
	});

	function stripe(faults: readonly ChaosInjection[] = [], apiBase?: string) {
		const world = pactBackedTransport(pact);
		const decodeForms: HttpTransport = (request) =>
			world.transport(
				new Headers(request.headers).get("content-type") === FORM
					? {
							...request,
							body: JSON.stringify(
								Object.fromEntries(new URLSearchParams(request.body)),
							),
						}
					: request,
			);
		const chaos = chaosTransport(decodeForms, faults);
		opened.push({ world, chaos, faults: faults.length });
		return {
			chaos,
			sent: () => world.calls.map((call) => call.method),
			provider: createStripeBillingProvider({
				secretKey: "sk_test_fixture",
				fetchImpl: fetchFromTransport(chaos.transport),
				...(apiBase ? { apiBase } : undefined),
			}),
		};
	}

	it("creates the tenant's customer and one payment intent", async () => {
		const { provider, chaos, sent } = stripe();
		expect(await provider.charge(invoice())).toEqual({
			status: "pending",
			externalId: "pi_pact_1",
		});
		expect(sent()).toEqual(["GET", "GET", "POST", "POST"]);
		for (const call of chaos.calls) {
			expect(call.url).toMatch(/^https:\/\/api\.stripe\.com\/v1\//u);
			expect(new Headers(call.headers).get("authorization")).toBe(
				"Bearer sk_test_fixture",
			);
		}
	});

	it("honours another API base", async () => {
		const { provider, chaos } = stripe([], "https://stripe.test/v1/");
		await provider.charge(invoice({ invoiceId: "inv_paid" }));
		expect(chaos.calls[0]?.url).toMatch(
			/^https:\/\/stripe\.test\/v1\/payment_intents\/search\?/u,
		);
	});

	it.each([
		["inv_paid", { status: "paid", externalId: "pi_pact_paid" }],
		["inv_processing", { status: "pending", externalId: "pi_pact_processing" }],
	])("reports the existing payment intent of %s", async (invoiceId, charge) => {
		const { provider, sent } = stripe();
		expect(await provider.charge(invoice({ invoiceId }))).toEqual(charge);
		expect(sent()).toEqual(["GET"]);
	});

	it("scales a currency that Stripe still takes in hundredths", async () => {
		const { provider } = stripe();
		expect(
			await provider.charge(
				invoice({
					invoiceId: "inv_isk",
					tenantId: "known",
					currency: "ISK",
					totalMinor: 5000,
				}),
			),
		).toEqual({ status: "pending", externalId: "pi_pact_isk" });
	});

	it("replaces a canceled payment intent", async () => {
		const { provider, sent } = stripe();
		expect(
			await provider.charge(
				invoice({ invoiceId: "inv_canceled", tenantId: "known" }),
			),
		).toEqual({ status: "pending", externalId: "pi_pact_2" });
		expect(sent()).toEqual(["GET", "GET", "POST"]);
	});

	it("reuses the customer and reports a declined payment as failed", async () => {
		const { provider, sent } = stripe();
		expect(
			await provider.charge(
				invoice({
					invoiceId: "inv_declined",
					tenantId: "known",
					currency: "EUR",
					totalMinor: 99_999_999,
				}),
			),
		).toEqual({ status: "failed", failureCode: "card_declined" });
		expect(sent()).toEqual(["GET", "GET", "POST"]);
	});

	it.each(
		[0, 1, 2, 3].flatMap((at) => [
			{ at, fault: "server-error" as const },
			{ at, fault: "rate-limited" as const },
			{ at, fault: "network-error" as const },
		]),
	)("throws when request $at ends in $fault", async (fault) => {
		const { provider, chaos } = stripe([fault]);
		await expect(provider.charge(invoice())).rejects.toThrow();
		expect(chaos.calls).toHaveLength(fault.at + 1);
	});
});
