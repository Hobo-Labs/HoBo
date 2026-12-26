import { STANDARD_RECIPE_TERMS } from "@hobo/cloud-defaults/deployment-recipes";
import { repoPath } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";
import { loadAppCatalog } from "../app-catalog.js";
import { type CheckoutReceipt, routeCheckout } from "../budget-route.js";
import { localCheckout } from "../checkout-local.js";
import { chooseStore, StoreRefused } from "../developer/choose-store.js";
import {
	ask,
	type DeveloperExample,
	runOffline,
} from "../developer/example.js";
import { serveApi } from "../developer/serve.js";
import { leaderboard } from "../leaderboard/example.js";
import manifest from "../package.json" with { type: "json" };
import { sqlApi } from "../sql-api/example.js";

const { apps } = await loadAppCatalog(repoPath("."));

function listing(id: string) {
	const app = apps.find((candidate) => candidate.id === id);
	if (!app?.developer) throw new Error(`${id} has no developer listing`);
	return { ...app, developer: app.developer };
}

async function routeWithLastCap(cap?: number) {
	const receipts: CheckoutReceipt[] = [];
	await routeCheckout(
		localCheckout(),
		() => undefined,
		(receipt) => receipts.push(receipt),
		cap,
	);
	return receipts;
}

const checkoutAnswer = ({ attempts, reason, result }: CheckoutReceipt) =>
	result.host === null
		? `${result.status} ${reason}, sent to ${attempts.length === 0 ? "no host" : "a host"}`
		: `${result.status} from ${result.host}`;

describe("checkout example", () => {
	it("gives the listed answers and forwards nothing over budget", async () => {
		const { endpoints } = listing("checkout").developer;
		for (let run = 0; run < 2; run += 1)
			expect((await routeWithLastCap()).map(checkoutAnswer)).toEqual(
				endpoints.map(({ result }) => result),
			);
	});

	it("routes the last request once the cap is raised as the listing says", async () => {
		const [failure] = listing("checkout").developer.failures;
		const [cap] = /(?<=--cap=)\d+/u.exec(failure?.fix ?? "") ?? [];
		const last = (await routeWithLastCap(Number(cap))).at(-1);
		expect(last?.result).toEqual({ host: "Cloudflare", status: 200 });
	});
});

function describeExample<Store>(example: DeveloperExample<Store>) {
	const { developer, recipes } = listing(example.id);

	describe(`${example.id} example`, () => {
		it("gives the listed answers on a clean start and after a reset", async () => {
			for (let run = 0; run < 2; run += 1)
				expect((await runOffline(example)).answers).toEqual(
					developer.endpoints,
				);
		});

		it("refuses a bad value, a form post and an unknown path", async () => {
			const { store, close } = await example.openOffline();
			await using site = await serveApi(example.api(store), 0);
			const { path } = example.refused;
			expect((await ask(fetch, example.refused, site.url)).result).toMatch(
				/^400 /u,
			);
			const post = (init: RequestInit) =>
				fetch(new URL(path, site.url), { method: "POST", ...init });
			expect((await post({ body: "{}" })).status).toBe(415);
			const json = { "content-type": "application/json" };
			expect((await post({ headers: json, body: "{" })).status).toBe(400);
			expect(
				(await post({ headers: json, body: "x".repeat(20_000) })).status,
			).toBe(413);
			expect(
				(await ask(fetch, { method: "GET", path: "/nothing" }, site.url))
					.result,
			).toMatch(/^404 /u);
			await close();
		});

		it("turns a request from another site away", async () => {
			const { store, close } = await example.openOffline();
			await using site = await serveApi(example.api(store), 0);
			const answer = await fetch(new URL("/health", site.url), {
				headers: { origin: "https://example.com" },
			});
			expect(answer.status).toBe(403);
			await close();
		});

		it("gives the listed reason for each store that doesn’t fit", () => {
			const others = Object.keys(example.stores.others);
			expect(others).not.toEqual([]);
			for (const id of others) {
				const failure = developer.failures.find(({ when }) =>
					when.includes(`--store=${id}`),
				);
				expect(failure).toBeDefined();
				expect(() => chooseStore(example, id)).toThrow(failure?.shows);
			}
			expect(() => chooseStore(example, "missing")).toThrow(StoreRefused);
			expect(() => chooseStore(example, example.stores.standard)).not.toThrow();
		});

		it("uses the recipe in its listing", () => {
			expect(recipes).toEqual([example.recipe]);
			const recipe = STANDARD_RECIPE_TERMS.find(
				({ id }) => id === example.recipe,
			);
			expect(developer.ownership).toEqual(
				recipe?.yards.map(({ providerId, lease }) => ({
					recipe: example.recipe,
					provider: providerId,
					claimWithinMinutes: providerId === "cloudflare" ? 60 : 24 * 60,
					unclaimed:
						providerId === "cloudflare"
							? "provider-deletes"
							: lease.cleanupPolicy,
				})),
			);
		});
	});
}

describeExample(sqlApi);
describeExample(leaderboard);

it("answers 503 while the store is unavailable, then recovers", async () => {
	const { store, close } = await sqlApi.openOffline();
	let available = false;
	const handler = sqlApi.api({
		query: (sql, values) =>
			available
				? store.query(sql, values)
				: Promise.reject(new Error("connection refused")),
	});
	const health = { method: "GET", path: "/health" } as const;
	const [, stopped] = listing("sql-api").developer.failures;
	expect((await ask(handler, health)).result).toBe(stopped?.shows);
	available = true;
	expect((await ask(handler, health)).result).toBe('200 {"status":"ready"}');
	await close();
});

it("includes a new leader from outside the first ten when the ranking changes", async () => {
	const { store, close } = await leaderboard.openOffline();
	for (let i = 0; i <= 10; i++)
		await store.execute(["ZADD", "leaderboard", String(i), `player${i}`]);
	let updated = false;
	const handler = leaderboard.api({
		execute: async (command) => {
			const answer = await store.execute(command);
			if (!updated && command[0] === "ZRANGE") {
				updated = true;
				await store.execute(["ZADD", "leaderboard", "11", "player0"]);
			}
			return answer;
		},
	});
	expect((await ask(handler, leaderboard.kept)).result).toMatch(
		/^200 \[\{"player":"player0","score":11\}/u,
	);
	await close();
});

it("keeps the highest score first when one changes during a read", async () => {
	const { store, close } = await leaderboard.openOffline();
	const score = (player: string, value: number) =>
		store.execute(["ZADD", "leaderboard", `${value}`, player]);
	await score("ana", 40);
	await score("bo", 30);
	const handler = leaderboard.api({
		execute: async (command) => {
			const answer = await store.execute(command);
			if (command[0] === "ZRANGE") await score("bo", 50);
			return answer;
		},
	});
	expect((await ask(handler, leaderboard.kept)).result).toBe(
		'200 [{"player":"bo","score":50},{"player":"ana","score":40}]',
	);
	await close();
});

it.each(["checkout", "sql-api", "leaderboard"])(
	"%s lists real commands and claims nothing hosted",
	(id) => {
		const { developer, page, outcome, targets } = listing(id);
		const commands = [...developer.start, ...developer.cleanup].flatMap(
			(line) => /^pnpm -C examples\/try-site (\S+)/u.exec(line)?.[1] ?? [],
		);
		expect(commands).not.toEqual([]);
		for (const command of commands)
			expect(Object.keys(manifest.scripts)).toContain(command);
		expect(
			targets.map(({ evidence, deploy }) => [
				evidence.mode,
				evidence.availability,
				deploy,
			]),
		).toEqual([
			["local", "available", true],
			["live", "unknown", false],
		]);
		expect(JSON.stringify([page, outcome])).not.toMatch(
			/cloudflare|neon|upstash|aws|postgres|redis|valkey/iu,
		);
	},
);
