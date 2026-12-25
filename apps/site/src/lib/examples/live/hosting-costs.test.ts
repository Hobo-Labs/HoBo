import {
	placementRecommendation,
	placementRecommendationView,
} from "@hobo/economics-pricing/placement-recommendation";
import {
	placementReason,
	placementSections,
} from "@hobo/economics-pricing/placement-statement";
import {
	placementGolden,
	serverCostBook,
	serverInventory,
} from "@hobo/economics-pricing/placement-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { costLines, hostingLines } from "../cost-lines.js";
import { describeBindle } from "./bindles.js";
import {
	costView,
	freeModel,
	type HostingInput,
	hostingCosts,
	hostingTerms,
	hostingView,
} from "./hosting-costs.js";
import { defaultNeeds } from "./hosting-needs.js";
import { apps } from "./types.js";

class Node {
	readonly children: Node[] = [];
	readonly dataset = {};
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
function shown(lines: () => readonly HTMLElement[]) {
	vi.stubGlobal("document", { createElement: (tag: string) => new Node(tag) });
	const root = new Node("section");
	root.append(...lines().map((el) => Object.assign(new Node(""), el)));
	return root.text();
}

const input: HostingInput = {
	app: "nod",
	resources: [{ name: "site", service: true }],
	places: ["browser", "cloudflare", "netlify", "vercel"],
	local: true,
	model: undefined,
	connected: ["netlify"],
	needs: defaultNeeds,
	now: Date.parse("2026-12-24"),
};
const totals = (change: Partial<HostingInput>) =>
	Object.fromEntries(
		hostingView({ ...input, ...change }).costs.options.map(
			({ title, total }) => [title, total],
		),
	);

describe("hosting costs in the rules dialog", () => {
	for (const { name, statement } of placementGolden)
		it(`shows the amounts and reasons of the shared ${name} statement`, () => {
			const text = shown(() => costLines(costView(statement)));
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
			"This browser (selected)": "USD 0.00",
			"Cloudflare Workers Free": "USD 0.00",
			"Cloudflare Workers Paid": "USD 5.00",
			"Netlify Free": "USD 0.00",
			"Netlify Personal": "USD 9.00",
			"Vercel Hobby": "USD 0.00",
			"Vercel Pro": "USD 20.00",
		});
		expect(totals({ places: ["browser"] })).toEqual({
			"This browser (selected)": "USD 0.00",
		});
	});

	it("declares usage for every resource of every example app", () => {
		for (const app of apps) {
			const { services, stores } = describeBindle(app);
			const resources = [
				...services.map((name) => ({ name, service: true })),
				...stores.map((name) => ({ name, service: false })),
			];
			expect(
				hostingCosts({ ...input, app, resources }).statement,
			).toMatchObject({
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
		expect(added.statement).toMatchObject({
			status: "refused",
			reasons: ["missing-usage:sessions"],
		});
		expect(
			shown(() => costLines(costView(added.statement))).join(),
		).not.toContain("USD");
		const { "This browser (selected)": browser, ...clouds } = totals({
			now: Date.parse("2027-03-23"),
		});
		expect(browser).toBe("USD 0.00");
		expect(Object.values(clouds)).toEqual(Array(6).fill("No estimate"));
	});

	it("keeps model cost separate and leaves it out of apps without a model", () => {
		const model = (kind: "local" | "metered" | undefined) =>
			hostingView({ ...input, model: kind && { kind } }).recommendation.model
				?.value;
		expect(model("metered")).toBe(
			"Unknown. No current model rate is declared.",
		);
		expect(model("local")).toContain("no per-token charge");
		expect(model(undefined)).toBeUndefined();
	});

	it("shows a free model route at no charge and dates it", () => {
		expect(
			hostingView({ ...input, model: freeModel }).recommendation.model?.value,
		).toBe("USD 0.00 a day, from free model routes dated 2026-12-23");
	});

	it("keeps a paid plan's fee after the app stops", () => {
		const after = (id: string) =>
			hostingView(input)
				.costs.options.find(({ title }) => title === id)
				?.lines.find(({ label }) => label.includes("after you stop"))?.value;
		expect(after("Vercel Pro")).toBe("USD 20.00 until you cancel the plan");
		expect(after("Vercel Hobby")).toBe("USD 0.00");
	});

	it("does not price this browser when its target is off", () => {
		expect(hostingCosts({ ...input, places: [] }).statement).toMatchObject({
			status: "refused",
			options: [{ reasons: ["feature:permission to route here"] }],
		});
	});

	it("shows an app that this browser cannot run without a total", () => {
		expect(totals({ local: false })["This browser"]).toBe("No estimate");
		expect(
			hostingCosts({ ...input, local: false, places: ["browser"] }).statement,
		).toMatchObject({
			status: "refused",
			reasons: ["no-compatible-hosting"],
			baseline: null,
			options: [{ reasons: ["feature:support for this app"] }],
		});
	});

	it("recommends one plan and moves when this browser cannot keep the app", () => {
		const { summary, details } = hostingView(input).recommendation;
		expect(summary.title).toBe("Recommended: keep your current hosting");
		expect(summary.lines).toContainEqual({
			label: "Region",
			value: "Wherever this device is",
		});
		expect(details?.lines[0]?.value).toBe("This browser");
		const moved = hostingView({ ...input, local: false }).recommendation;
		expect(moved.summary.title).toBe("Recommended: move to new hosting");
		expect(moved.details?.lines[0]?.value).toBe("Cloudflare Workers Free");
	});

	it("follows a credit until its end date without changing the input", () => {
		const first = (expires: string, now = input.now) =>
			totals({
				now,
				needs: {
					...defaultNeeds,
					credit: { provider: "vercel", amount: "8", expires },
				},
			})["Vercel Pro"];
		const before = JSON.stringify(input);
		expect(first("2027-02-01")).toBe("USD 12.00");
		expect(first("2026-12-30")).toBe("USD 16.00");
		expect(first("2026-12-24")).toBe("USD 20.00");
		expect(JSON.stringify(input)).toBe(before);
	});

	it("rejects plans over the limit and says how to allow a region or account", () => {
		const over = (limit: string) =>
			hostingCosts({ ...input, needs: { ...defaultNeeds, limit } })
				.overLimitIds;
		expect(over("0")).toEqual([
			"Cloudflare Workers Paid",
			"Netlify Personal",
			"Vercel Pro",
		]);
		expect(over("5")).toEqual(["Netlify Personal", "Vercel Pro"]);
		const noFit = (needs: Partial<typeof defaultNeeds>) =>
			hostingView({
				...input,
				local: false,
				places: ["cloudflare"],
				needs: { ...defaultNeeds, ...needs },
			}).recommendation;
		expect(noFit({ region: "European Union" })).toMatchObject({
			summary: { title: "No plan fits yet" },
			remedies: [
				"Change the region to Anywhere to consider Cloudflare Workers Free, Cloudflare Workers Paid instead.",
			],
		});
		expect(
			hostingCosts({
				...input,
				needs: { ...defaultNeeds, region: "United States" },
			}),
		).toMatchObject({
			plan: null,
			remedies: [{ kind: "change-region", region: "Anywhere" }],
		});
		expect(noFit({ connectedOnly: true })).toMatchObject({
			summary: { title: "No plan fits yet" },
			remedies: [
				"Add your Cloudflare account to consider Cloudflare Workers Free, Cloudflare Workers Paid.",
			],
		});
	});

	it("shows an adopted server beside a dedicated VM, with model cost apart", () => {
		const result = placementRecommendation(serverCostBook, serverInventory);
		const text = shown(() =>
			hostingLines({
				recommendation: placementRecommendationView(result),
				costs: costView(result.statement),
				notes: [],
				guide: undefined,
			}),
		);
		expect(text).toEqual(
			expect.arrayContaining([
				"Estimated cost a month: USD 8.40 first, then USD 7.80",
				"AI model, billed separately: Billed by your own subscription. Amount unknown.",
				"Compare 2 options",
				"adopted-server",
				"dedicated-vm (selected)",
				"Back to the recommendation",
			]),
		);
	});

	it("warns that a model sign-in can cost extra and links Nod’s guide", () => {
		const extra = "Signing in to a model or choosing its plan can cost extra.";
		const nod = hostingView({ ...input, app: "nod", model: freeModel });
		expect(nod.notes).toContain(extra);
		expect(nod.guide?.href).toBe("https://nod.n8n.io/docs/deploy/providers/");
		expect(hostingView({ ...input, app: "hello" }).notes).not.toContain(extra);
		expect(hostingView({ ...input, app: "hello" }).guide).toBeUndefined();
	});

	it("changes the confirmed terms with the day, limit, credit, region or account", () => {
		const base = hostingTerms(input);
		expect(hostingTerms({ ...input, now: input.now + 1 })).toBe(base);
		const changes: Partial<HostingInput>[] = [
			{ now: input.now + 86_400_000 },
			{ connected: ["netlify", "vercel"] },
			{ places: ["browser"] },
			{ needs: { ...defaultNeeds, limit: "6" } },
			{ needs: { ...defaultNeeds, region: "United States" } },
			{ needs: { ...defaultNeeds, connectedOnly: true } },
			{
				needs: {
					...defaultNeeds,
					credit: { provider: "vercel", amount: "8", expires: "2027-02-01" },
				},
			},
		];
		for (const change of changes)
			expect(hostingTerms({ ...input, ...change })).not.toBe(base);
	});
});
