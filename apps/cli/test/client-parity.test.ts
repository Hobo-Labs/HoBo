import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	placementRecommendation,
	placementRecommendationView,
} from "@hobo/economics-pricing/placement-recommendation";
import {
	placementCostBook,
	serverCostBook,
	serverInventory,
} from "@hobo/economics-pricing/placement-testing";
import { type DeploymentOffer, offerPayloadBody } from "@hobo/manifest-recipes";
import { sha256Of } from "@hobo/manifest-trust";
import { createHoboMcpServer } from "@hobo/mcp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";
import { handleMcpMessage, localOperatorAuth } from "../src/mcp-stdio.js";
import {
	createOfferKeys,
	publishOfferEvidence,
	publishTrustRoot,
	writeOfferProject,
} from "./support/offer-projects.js";

const NOW = serverInventory.startDay * 86_400_000;
const OFFER_TTL = 15 * 60_000;
const keys = createOfferKeys();
const site = {
	providerId: "netlify",
	productDefinitionId: "netlify.anonymous-static-site/v1",
};
const store = {
	providerId: "upstash",
	productDefinitionId: "upstash.temporary-redis/v1",
};
const [siteUsage] = placementCostBook.usage;
const stateful = {
	workload: serverInventory.workload,
	recipe: "recipe.fixture.stateful-assistant/v1",
	project: {
		name: "assistant",
		resources: { server: "web", files: "kv" },
		require: ["web.static/v1", "kv.redis-compatible/v1"],
		recipes: "stateful-assistant",
	},
	products: [site, store],
	costBook: serverCostBook,
	resources: serverInventory.resources.toReversed(),
	destinations: ["netlify", "upstash"],
	host: "dedicated-vm",
	firstMonth: "8.4",
} as const;
const stateless = {
	workload: "generated-report",
	recipe: "recipe.netlify.claimable-generated-report/v1",
	project: {
		name: "generated-report",
		resources: { site: "web" },
		recipes: "netlify-report",
	},
	products: [site],
	costBook: {
		...placementCostBook,
		usage: [{ ...siteUsage, resource: "site" }],
	},
	resources: [{ name: "site", service: true }],
	destinations: ["netlify"],
	host: "current-host",
	firstMonth: "0",
} as const;

const ToolResult = z.object({
	isError: z.boolean(),
	content: z.tuple([z.object({ text: z.string() })]),
});

let root = "";
let home = "";
let runtime: ReturnType<typeof createDefaultYardRuntime>;
let cli: ReturnType<typeof createComposedHoboCli>;
let agentCli: ReturnType<typeof createComposedHoboCli>;

beforeEach(async () => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	root = await mkdtemp(path.join(tmpdir(), "hobo-client-parity-"));
	home = path.join(root, "home");
	runtime = createDefaultYardRuntime({ env: {} });
	cli = createComposedHoboCli({ yardRuntime: runtime });
	agentCli = createComposedHoboCli({ yardRuntime: runtime, ownerAbsent: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

type App = typeof stateful | typeof stateless;

async function install(
	app: App,
	{ products = app.products, costBook = app.costBook }: Partial<App> = {},
) {
	const cwd = path.join(root, app.workload);
	await writeOfferProject(cwd, app.project);
	await writeFile(path.join(cwd, "hobo.costs.json"), JSON.stringify(costBook));
	await publishTrustRoot(home, keys, ["netlify", "upstash"]);
	for (const product of products)
		await publishOfferEvidence(home, keys, NOW, product);
	const shared = placementRecommendation(costBook, {
		workload: app.workload,
		startDay: serverInventory.startDay,
		resources: app.resources,
	});
	return { cwd, shared };
}

async function answers(cwd: string, verb: string, ...args: string[]) {
	const { exitCode, stdout } = await cli.run([verb, ...args, "--json"], {
		cwd,
	});
	const { verb: _verb, context: _context, ...fromCli } = JSON.parse(stdout);
	const response = await handleMcpMessage(
		createHoboMcpServer({ cli: agentCli }),
		localOperatorAuth({}),
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: verb, arguments: { cwd, args } },
		}),
	);
	const { isError, content } = ToolResult.parse(response?.result);
	const [{ text }] = content;
	expect(isError).toBe(exitCode !== 0);
	expect(text).not.toContain(root);
	return { fromCli, fromMcp: JSON.parse(text) };
}

async function ask(...question: Parameters<typeof answers>) {
	const { fromCli, fromMcp } = await answers(...question);
	expect(fromMcp).toEqual(fromCli);
	return fromCli;
}

const offerQuestion = (app: App) =>
	["offer", app.recipe, "--at", String(NOW), "--home", home] as const;

describe("CLI and MCP clients", () => {
	it.each([stateful, stateless])(
		"get the same $workload offer, price and expiry",
		async (app) => {
			const { cwd, shared } = await install(app);
			const { fromCli, fromMcp } = await answers(cwd, ...offerQuestion(app));
			const { code, data } = fromCli;
			expect(code).toBe("HOBO_OFFER_COMPILED");
			expect(fromMcp.code).toBe(code);
			const { signature, ...terms } = data.offer;
			expect(fromMcp.data.offer).toEqual(terms);
			expect(signature.payloadDigest).toBe(data.termsDigest);
			expect(fromMcp.data.termsDigest).toBe(data.termsDigest);
			expect(fromMcp.data).not.toHaveProperty("offerDigest");
			const offer: DeploymentOffer = data.offer;
			expect(offer.schemaVersion).toBe("hobo.deployment-offer/v1");
			expect(offer.providers.map(({ providerId }) => providerId)).toEqual(
				app.destinations,
			);
			expect(offer.sponsoredCostCapMinorUnits).toBe(0);
			expect(offer.expiresAtMs).toBe(NOW + OFFER_TTL);
			expect(offer.signature.payloadDigest).toBe(
				sha256Of(offerPayloadBody(offer)),
			);

			const { costs } = (await ask(cwd, "plan")).data;
			expect(costs).toEqual(shared.statement);
			expect(costs.selectedId).toBe(app.host);
			expect(shared.plan).toMatchObject({
				id: app.host,
				firstMonth: app.firstMonth,
			});
			expect(placementRecommendationView(shared).details?.lines).toContainEqual(
				{ label: "Provider", value: costs.selectedId },
			);
		},
	);

	it("get the same reasons when no destination or price fits", async () => {
		const { cwd, shared } = await install(stateful, {
			products: [site],
			costBook: {
				...serverCostBook,
				quotes: { ...serverCostBook.quotes, maxFirstMonthCost: "5" },
			},
		});
		const { code, data } = await ask(cwd, ...offerQuestion(stateful));
		expect(code).toBe("HOBO_OFFER_REJECTED");
		expect(data.offer).toBeUndefined();
		expect(data.rejections).toEqual([
			{
				code: "EVIDENCE_STALE",
				detail:
					"upstash.temporary-redis/v1: no trust evidence was recorded for this provider adapter",
			},
		]);

		const { costs } = (await ask(cwd, "plan")).data;
		expect(costs).toEqual(shared.statement);
		expect(costs).toMatchObject({
			status: "refused",
			reasons: ["over-budget"],
			selectedId: null,
		});
		expect(placementRecommendationView(shared).remedies).toEqual([
			"Raise the first-month limit to USD 8.40. That is the lowest estimate.",
		]);
	});

	it("preview the same cleanup without removing anything", async () => {
		const { cwd } = await install(stateful);
		const up = await cli.run(["up", "--json"], { cwd });
		expect(up.exitCode).toBe(0);
		const journal = () =>
			Array.fromAsync(runtime.store.read("deployment:assistant"));
		const before = await journal();
		const { data } = await ask(cwd, "down", "--what-if");
		expect(data).toEqual({
			command: "down",
			deploymentId: "assistant",
			whatIf: true,
			wouldDestroy: ["files", "server"],
		});
		expect(await journal()).toEqual(before);
	});
});
