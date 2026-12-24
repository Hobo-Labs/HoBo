import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import text from "../../evidence/checkout.json?raw";
import {
	checkoutEvidence,
	describeStep,
	readCheckoutEvidence,
} from "./checkout-evidence.js";

const record = "../../evidence/checkout.json";
const approval = "../../evidence/checkout.ref";
const sha256 = createHash("sha256").update(text).digest("hex");

it("shows every recorded request and refusal once", () => {
	expect(checkoutEvidence).toBeDefined();
	if (!checkoutEvidence) return;
	const { replay, timelines } = checkoutEvidence;
	for (const [run, { lanes, shares }] of [
		[replay.budget, timelines.budget],
		[replay.recovery, timelines.recovery],
	] as const) {
		const { totals } = run;
		expect(
			Object.fromEntries(lanes.map(({ name, marks }) => [name, marks.length])),
		).toEqual(
			Object.fromEntries(
				Object.entries({
					AWS: totals.aws,
					Cloudflare: totals.cloudflare,
					Failed: totals.failed,
					Refused: totals.refused,
				}).filter(([, count]) => count > 0),
			),
		);
		expect(shares.reduce((sum, { width }) => sum + width, 0)).toBeCloseTo(100);
	}
});

it("describes the choice, shift, refusal, stopped host and recovery", () => {
	const told = [
		...(checkoutEvidence?.replay.budget.steps ?? []),
		...(checkoutEvidence?.replay.recovery.steps ?? []),
	].map(describeStep);
	expect(told).toEqual(
		expect.arrayContaining([
			"HoBo stayed on AWS. AWS cost $0.00 after its $8.00 credit and Cloudflare cost $3.00, with a limit of $5.00.",
			"HoBo chose Cloudflare. AWS cost $8.00 and Cloudflare cost $3.00, with a limit of $5.00.",
			"HoBo chose neither host. AWS cost $8.00 and Cloudflare cost $3.00, with a limit of $2.00.",
			expect.stringContaining(
				"The limit dropped to $2.00. HoBo refused 5 requests before sending them",
			),
			"We killed the Cloudflare process.",
			"Cloudflare failed its health check.",
			"HoBo sent all traffic back to AWS.",
			"AWS passed its health check.",
		]),
	);
});

it("approves only the exact record the owner reviewed", () => {
	const approved = (files: Readonly<Record<string, string>>) =>
		readCheckoutEvidence({ [record]: text, ...files })?.approved;
	expect(approved({ [approval]: `${sha256}\n` })).toBe(true);
	expect(approved({})).toBe(false);
	expect(approved({ [approval]: "0".repeat(64) })).toBe(false);
	expect(approved({ [approval]: sha256, [record]: `${text}\n` })).toBe(false);
});

it.each([
	["missing", {}],
	["malformed", { [record]: "{" }],
	["altered", { [record]: text.replace('"failed":0', '"failed":1') }],
])("shows no run when the record is %s", (_, files) => {
	expect(
		readCheckoutEvidence({ [approval]: sha256, ...files }),
	).toBeUndefined();
});
