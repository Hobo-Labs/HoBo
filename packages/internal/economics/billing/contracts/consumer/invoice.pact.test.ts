import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MessageProviderPact,
	Pact,
	v4SynchronousBodyHandler,
} from "@pact-foundation/pact";
import { expect, it } from "vitest";
import { parseInvoice } from "../../src/_generated/cue/billing/parse.js";
import { buildInvoice } from "../../src/invoice.js";

const line = {
	unit: "period",
	quantity: "1",
	occurrencePeriod: "2026-10",
};
const invoice = {
	invoiceId: "inv_97bb1f9b805346d7eb96fc4339fdd84e",
	tenantId: "acme",
	periodId: "2026-10",
	currency: "USD",
	lines: [
		{ ...line, kind: "base-fee", category: "Plan", amountMinor: 1000 },
		{
			...line,
			kind: "usage",
			category: "Compute",
			quantity: "120.5",
			unit: "second",
			amountMinor: 121,
		},
		{ ...line, kind: "discount", category: "Discount", amountMinor: -112 },
	],
	totalMinor: 1009,
	closedAt: "2026-11-01T00:00:00.000Z",
};

function billedInvoice() {
	return buildInvoice({
		tenantId: "acme",
		periodId: "2026-10",
		currency: "USD",
		closedAt: "2026-11-01T00:00:00.000Z",
		usage: [
			{
				periodId: "2026-10",
				eventType: "run.compute",
				unit: "second",
				priorQuantity: "0",
				totalQuantity: "120.5",
			},
		],
		planAt: () => ({
			planId: "fixture",
			revision: 1,
			currency: "USD",
			baseFeeMinor: 1000,
			discountBasisPoints: 1000,
			platformFeeBasisPoints: 0,
			meters: [
				{
					eventType: "run.compute",
					unit: "second",
					category: "Compute",
					includedQuantity: "0",
					unitPriceMinor: "1",
				},
			],
		}),
	});
}

it("verifies the invoice a payment provider charges", async () => {
	const dir = await mkdtemp(join(tmpdir(), "billing-pact-"));
	try {
		const provider = "@hobo/economics-billing";
		const description = "A closed invoice to charge";
		await new Pact({
			consumer: "@hobo/fleet-connectivity",
			provider,
			dir,
			logLevel: "error",
		})
			.addAsynchronousInteraction()
			.expectsToReceive(description, (builder) =>
				builder.withJSONContent(invoice),
			)
			.executeTest(
				v4SynchronousBodyHandler((message) => {
					const { lines, totalMinor } = parseInvoice(message);
					expect(lines.reduce((sum, each) => sum + each.amountMinor, 0)).toBe(
						totalMinor,
					);
				}),
			);
		const files = (await readdir(dir, { recursive: true })).filter((file) =>
			file.endsWith(".json"),
		);
		expect(files).toHaveLength(1);
		await new MessageProviderPact({
			provider,
			logLevel: "error",
			pactUrls: files.map((file) => join(dir, file)),
			messageProviders: { [description]: async () => ({ ...billedInvoice() }) },
		}).verify();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
