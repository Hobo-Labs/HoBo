import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deploymentIdFor } from "@hobo/commands";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import {
	createComposedHoboCli,
	createDefaultYardRuntime,
} from "../src/index.js";
import { ownerOfferAuthority, pinOfferOwner } from "../src/offer-authority.js";
import { readOfferEvents } from "../src/offer-journal.js";
import { callMcpTool } from "./support/mcp-tool.js";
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
afterEach(async () => {
	vi.useRealTimers();
	await rm(root, { recursive: true, force: true });
});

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

async function tell(
	cwd: string,
	command: readonly string[],
	env?: NodeJS.ProcessEnv,
) {
	const { isError, text } = await callMcpTool(agentCli, cwd, command, env);
	expect(text).not.toContain(root);
	return { isError, fromMcp: JSON.parse(text) };
}

async function answers(cwd: string, verb: string, ...args: string[]) {
	const { exitCode, stdout } = await cli.run([verb, ...args, "--json"], {
		cwd,
	});
	const { verb: _verb, context: _context, ...fromCli } = JSON.parse(stdout);
	const { isError, fromMcp } = await tell(cwd, [verb, ...args]);
	expect(isError).toBe(exitCode !== 0);
	return { fromCli, fromMcp };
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
			Array.fromAsync(runtime.store.read(`deployment:${deploymentIdFor(cwd)}`));
		const before = await journal();
		const { data } = await ask(cwd, "down", "--what-if");
		expect(data).toEqual({
			command: "down",
			deploymentId: deploymentIdFor(cwd),
			execution: { mode: "simulation", availability: "available" },
			whatIf: true,
			wouldDestroy: ["files", "server"],
		});
		expect(await journal()).toEqual(before);
	});
});

describe("an offer decision", () => {
	const BROKER = "https://broker.example.com";
	const launch = () =>
		["up", "--broker", BROKER, "--anonymous", "--home", home] as const;
	const fetched = vi.fn<typeof fetch>();

	beforeEach(() => {
		fetched.mockReset().mockRejectedValue(new Error("offline"));
		vi.stubGlobal("fetch", fetched);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	async function decide(cwd: string, args: readonly string[]) {
		const { stdout } = await cli.run(["offer", ...args, "--json"], { cwd });
		return JSON.parse(stdout);
	}

	async function reviewed() {
		const { cwd } = await install(stateful);
		const [, ...question] = offerQuestion(stateful);
		const { offer, offerDigest } = (await decide(cwd, question)).data;
		const terms = [...question, "--digest", offerDigest];
		return {
			cwd,
			offerDigest,
			accept: [
				"accept",
				...terms,
				"--consent",
				offer.requiredConsents.join(","),
			],
			decline: ["decline", ...terms],
			withdraw: ["withdraw", "--home", home],
		};
	}

	async function accepted() {
		const review = await reviewed();
		expect((await decide(review.cwd, review.accept)).status).toBe("accepted");
		return review;
	}

	const effects = async (projectDir: string) => ({
		decisions: await readOfferEvents({ home, projectDir }),
		deployment: await Array.fromAsync(
			runtime.store.read(`deployment:${deploymentIdFor(projectDir)}`),
		),
		requests: fetched.mock.calls.length,
	});

	async function refusedAlike(cwd: string, code: string) {
		const before = await effects(cwd);
		for (const [verb, ...args] of [launch(), ["up", "--home", home] as const]) {
			const { fromCli, fromMcp } = await answers(cwd, verb, ...args);
			const { remediation, ...refusal } = fromCli;
			expect(refusal).toMatchObject({ ok: false, code });
			expect(fromMcp).toEqual({
				...refusal,
				remediation: remediation.map((step: string) =>
					step.replaceAll(` --cwd '${cwd}' --home '${home}'`, ""),
				),
			});
		}
		expect(await effects(cwd)).toEqual(before);
		expect(before).toMatchObject({ deployment: [], requests: 0 });
	}

	it("reads the same to both clients after each choice", async () => {
		const { cwd, accept, decline, withdraw, offerDigest } = await reviewed();
		const status = () => ask(cwd, "offer", "status", "--home", home);
		expect((await status()).data.decision).toBeNull();
		for (const [choice, decision] of [
			[accept, "accepted"],
			[decline, "declined"],
			[withdraw, "withdrawn"],
		] as const) {
			const chosen = await decide(cwd, choice);
			const { data } = await status();
			expect(data).toMatchObject({ decision, offerDigest });
			expect(data.decisionDigest).toBe(chosen.data.decisionDigest);
		}
	});

	it("cannot be made, replayed or undone through MCP", async () => {
		const { cwd, accept, decline, withdraw } = await accepted();
		for (const settle of [undefined, withdraw]) {
			if (settle) await decide(cwd, settle);
			const before = await effects(cwd);
			for (const choice of [accept, decline, withdraw])
				expect(await tell(cwd, ["offer", ...choice])).toMatchObject({
					isError: true,
					fromMcp: { code: "HOBO_OFFER_UNAUTHORIZED" },
				});
			expect(await effects(cwd)).toEqual(before);
		}
	});

	it("does not let a proposal-only client deploy", async () => {
		const { cwd } = await accepted();
		const before = await effects(cwd);
		const proposer = { HOBO_MCP_TOOLS: "offer,plan" };
		expect(
			(await tell(cwd, offerQuestion(stateful), proposer)).fromMcp.status,
		).toBe("previewed");
		for (const command of [launch(), ["up"], ["down"]])
			expect(await tell(cwd, command, proposer)).toMatchObject({
				isError: true,
				fromMcp: { code: "MCP_SCOPE_DENIED" },
			});
		expect(await effects(cwd)).toEqual(before);
	});

	it("stops both clients once it expires, even when replayed", async () => {
		const { cwd, accept, withdraw } = await accepted();
		vi.setSystemTime(NOW + OFFER_TTL);
		await refusedAlike(cwd, "HOBO_UP_OFFER_EXPIRED");
		await decide(cwd, withdraw);
		const before = await effects(cwd);
		expect((await decide(cwd, accept)).code).toBe("HOBO_OFFER_NOT_ACCEPTABLE");
		expect(await effects(cwd)).toEqual(before);
	});

	it("stops both clients when declined and frees them when withdrawn", async () => {
		const { cwd, decline, withdraw } = await reviewed();
		await decide(cwd, decline);
		await refusedAlike(cwd, "HOBO_UP_OFFER_DECLINED");
		await decide(cwd, withdraw);
		await cli.run([...launch()], { cwd });
		expect(fetched).toHaveBeenCalled();
	});

	it("still stops an agent that names another home", async () => {
		const { cwd, accept, decline } = await reviewed();
		await decide(cwd, decline);
		vi.stubEnv("HOBO_HOME", home);
		const before = await effects(cwd);
		const other = path.join(root, "other-home");
		expect(await tell(cwd, [...launch().slice(0, -1), other])).toMatchObject({
			isError: true,
			fromMcp: { code: "HOBO_UP_OFFER_DECLINED" },
		});
		expect(await effects(cwd)).toEqual(before);

		await cli.run(["offer", ...accept, "--home", other], { cwd });
		vi.stubEnv("HOBO_HOME", other);
		expect((await tell(cwd, launch())).fromMcp.code).toBe(
			"HOBO_UP_OFFER_DECLINED",
		);
		expect(await effects(cwd)).toEqual(before);
	});

	it("stops an agent whose HOBO_HOME hides a decline in the account's own home", async () => {
		const { cwd, accept, decline } = await reviewed();
		const other = path.join(root, "other-home");
		const relocated = async () => {
			const result = await createBrokerAwareUpCommand({
				runtime,
				env: { HOBO_AGENT_ID: "agent:builder", HOBO_HOME: other },
				accountHome: () => home,
			}).run({
				context: { cwd, projectDir: cwd },
				flags: { broker: BROKER, anonymous: true },
				args: [],
				emitProgress: () => {},
			} as never);
			return result.code;
		};
		await cp(home, other, { recursive: true });
		await decide(cwd, decline);
		expect(await relocated()).toBe("HOBO_UP_OFFER_DECLINED");
		await rm(path.join(home, "claims/offer-owner.json"));
		expect(await relocated()).toBe("HOBO_OFFER_OWNER_UNKNOWN");
		await decide(cwd, decline);
		expect(fetched).not.toHaveBeenCalled();

		const { stdout } = await cli.run(
			["offer", ...accept, "--home", other, "--json"],
			{ cwd },
		);
		expect(JSON.parse(stdout).status).toBe("accepted");
		expect(await relocated()).not.toContain("OFFER");
		expect(fetched).toHaveBeenCalled();
	});

	it("stops both clients when the owner key is revoked or replaced", async () => {
		const { cwd } = await accepted();
		const claims = path.join(home, "claims");
		await rm(path.join(claims, "offer-owner.json"));
		await refusedAlike(cwd, "HOBO_OFFER_OWNER_UNKNOWN");
		await rm(path.join(claims, "action-key"));
		pinOfferOwner(home, ownerOfferAuthority(home));
		await refusedAlike(cwd, "HOBO_UP_OFFER_CHANGED");
	});

	it("is not shown to a client using another owner's home", async () => {
		const { cwd, offerDigest } = await accepted();
		const before = await effects(cwd);
		const other = path.join(root, "other-home");
		const seen = await ask(cwd, "offer", "status", "--home", other);
		expect(seen.data).toEqual({ command: "offer", decision: null });
		expect(JSON.stringify(seen)).not.toContain(offerDigest);
		expect(await effects(cwd)).toEqual(before);
	});
});
