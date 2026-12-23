import {
	placementReason,
	placementSections,
} from "@hobo/economics-pricing/placement-statement";
import { placementGolden } from "@hobo/economics-pricing/placement-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { costLines } from "../cost-lines.js";
import { describeBindle } from "./bindles.js";
import {
	costView,
	freeModel,
	type HostingInput,
	hostingCosts,
	hostingView,
} from "./hosting-costs.js";
import { apps } from "./types.js";

class Node {
	readonly children: Node[] = [];
	textContent = "";
	constructor(readonly tag: string) {}
	append(...nodes: Node[]) {
		this.children.push(...nodes);
	}
	text(): string[] {
		if (this.tag === "div")
			return [this.children.map((child) => child.textContent).join(": ")];
		return this.children.length
			? this.children.flatMap((child) => child.text())
			: [this.textContent];
	}
}
afterEach(() => vi.unstubAllGlobals());
function shown(view: Parameters<typeof costLines>[0]) {
	vi.stubGlobal("document", { createElement: (tag: string) => new Node(tag) });
	const root = new Node("section");
	root.append(...costLines(view).map((el) => Object.assign(new Node(""), el)));
	return root.text();
}

const input: HostingInput = {
	app: "todo",
	resources: [{ name: "site", service: true }],
	places: ["browser", "cloudflare", "netlify", "vercel"],
	local: true,
	model: undefined,
	now: Date.parse("2026-12-24"),
};
const totals = (change: Partial<HostingInput>) =>
	Object.fromEntries(
		hostingView({ ...input, ...change }).options.map(({ title, total }) => [
			title,
			total,
		]),
	);

describe("hosting costs in the rules dialog", () => {
	for (const { name, statement } of placementGolden)
		it(`shows the amounts and reasons of the shared ${name} statement`, () => {
			const text = shown(costView(statement));
			for (const { title, lines } of placementSections(statement)) {
				expect(text).toContain(title);
				for (const { label, value } of lines)
					expect(text).toContain(`${label}: ${value}`);
			}
			expect(text).toEqual(
				expect.arrayContaining(
					statement.reasons.map((code) => `${code}: ${placementReason(code)}`),
				),
			);
		});

	it("prices each plan that the routing rule can use", () => {
		expect(totals({})).toEqual({
			"This browser": "USD 0.00",
			"Cloudflare Workers Free": "USD 0.00",
			"Cloudflare Workers Paid": "USD 5.00",
			"Netlify Free": "USD 0.00",
			"Netlify Personal": "USD 9.00",
			"Vercel Hobby": "USD 0.00",
			"Vercel Pro": "USD 20.00",
		});
		expect(totals({ places: ["browser"] })).toEqual({
			"This browser": "USD 0.00",
		});
	});

	it("declares usage for every resource of every example app", () => {
		for (const app of apps) {
			const { services, stores } = describeBindle(app);
			const resources = [
				...services.map((name) => ({ name, service: true })),
				...stores.map((name) => ({ name, service: false })),
			];
			expect(hostingCosts({ ...input, app, resources })).toMatchObject({
				status: "priced",
				resources: resources.map(({ name }) => name),
			});
		}
	});

	it("drops the totals when a resource or the date invalidates them", () => {
		const added = hostingCosts({
			...input,
			resources: [...input.resources, { name: "sessions", service: false }],
		});
		expect(added).toMatchObject({
			status: "refused",
			reasons: ["missing-usage:sessions"],
		});
		expect(shown(costView(added)).join()).not.toContain("USD");
		const { "This browser": browser, ...clouds } = totals({
			now: Date.parse("2027-03-23"),
		});
		expect(browser).toBe("USD 0.00");
		expect(Object.values(clouds)).toEqual(Array(6).fill("No estimate"));
	});

	it("keeps model cost separate and leaves it out of apps without a model", () => {
		const model = (kind: "local" | "metered" | undefined) =>
			hostingView({ ...input, model: kind && { kind } }).summary.lines.find(
				({ label }) => label.startsWith("AI model"),
			)?.value;
		expect(model("metered")).toBe(
			"Unknown. No current model rate is declared.",
		);
		expect(model("local")).toContain("no per-token charge");
		expect(model(undefined)).toBeUndefined();
	});

	it("shows a free model route at no charge and dates it", () => {
		expect(
			hostingView({ ...input, model: freeModel }).summary.lines.at(-1)?.value,
		).toBe("USD 0.00 a day, from free model routes dated 2026-12-23");
	});

	it("keeps a paid plan's fee after the app stops", () => {
		const after = (id: string) =>
			hostingView(input)
				.options.find(({ title }) => title === id)
				?.lines.find(({ label }) => label.includes("after you stop"))?.value;
		expect(after("Vercel Pro")).toBe("USD 20.00 until you cancel the plan");
		expect(after("Vercel Hobby")).toBe("USD 0.00");
	});

	it("does not price this browser when its target is off", () => {
		expect(hostingCosts({ ...input, places: [] })).toMatchObject({
			status: "refused",
			options: [{ reasons: ["feature:permission to route here"] }],
		});
	});

	it("shows an app that this browser cannot run without a total", () => {
		expect(totals({ local: false })["This browser"]).toBe("No estimate");
		expect(
			hostingCosts({ ...input, local: false, places: ["browser"] }),
		).toMatchObject({
			status: "refused",
			reasons: ["no-compatible-hosting"],
			baseline: null,
			options: [{ reasons: ["feature:support for this app"] }],
		});
	});
});
