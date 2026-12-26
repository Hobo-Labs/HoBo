import { create, type JsonValue, toJson } from "@bufbuild/protobuf";
import {
	BuildRecordSchema,
	CD_EVENTS,
	CD_STREAMS,
	PipelineRecordSchema,
	PromotionRecordSchema,
	PromotionState,
} from "@hobo/cd-core";
import axe from "axe-core";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import {
	type Actor,
	app,
	csrf,
	digest,
	openOperatorWorld,
} from "./operator-world.js";

declare global {
	interface Window {
		axe: typeof axe;
	}
}

const moving = `promo_${"1".repeat(24)}`;
const waiting = `promo_${"2".repeat(24)}`;
const page = `/v1/cd/dashboard?pipeline=${app}`;

let browser: Browser;
beforeAll(async () => {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	browser = await chromium.launch(executablePath ? { executablePath } : {});
}, 60_000);
afterAll(() => browser?.close());

async function openDelivery(width = 1440) {
	const world = await openOperatorWorld({ campId: "yard/shop" });
	onTestFinished(() => world.close());
	world.control.enabled = true;
	const { cd, ctx, store } = world.runtime;
	const applied = await cd.pipelines.apply(
		create(PipelineRecordSchema, {
			name: app,
			bindle: app,
			nodes: [
				{
					name: "staging",
					campIds: ["yard/shop"],
					fromSources: ["origin:manifest"],
				},
			],
		}),
		ctx,
	);
	expect(applied.ok).toBe(true);
	const buildId = digest("bad build");
	const append = async (
		stream: string,
		type: string,
		data: JsonValue,
		expectedSeq = 0,
	) =>
		store.append(stream, [{ type, data: JSON.parse(JSON.stringify(data)) }], {
			tenant: ctx.tenant,
			actor: ctx.principal,
			expectedSeq,
		});
	const seed = async () => {
		await append(
			CD_STREAMS.build(buildId),
			CD_EVENTS.BuildRecorded,
			toJson(
				BuildRecordSchema,
				create(BuildRecordSchema, {
					buildId,
					alias: "bad-fox",
					manifest: { bindle: app },
				}),
			),
		);
		for (const promotionId of [moving, waiting])
			await append(
				CD_STREAMS.promotion(promotionId),
				CD_EVENTS.EnvPromoteRequested,
				toJson(
					PromotionRecordSchema,
					create(PromotionRecordSchema, {
						promotionId,
						buildId,
						pipeline: app,
						node: "staging",
						targetCampIds: ["yard/shop"],
						state: PromotionState.QUEUED,
					}),
				),
			);
		await append(
			CD_STREAMS.promotion(waiting),
			"saga.StepEmitted",
			{
				sagaId: `cd.promotion:${waiting}`,
				step: "yard/shop|approval-requested",
				emittedType: `promotion:${waiting}/yard/shop ${ctx.now() + 600_000}`,
			},
			1,
		);
	};
	const signIn = async (actor?: Actor) => {
		const context = await browser.newContext({
			baseURL: world.origin,
			viewport: { width, height: 900 },
		});
		onTestFinished(() => context.close());
		context.setDefaultTimeout(10_000);
		if (actor)
			await context.addCookies([
				{ name: "actor", value: actor, url: world.origin },
			]);
		const tab = await context.newPage();
		const response = await tab.goto(page);
		return { tab, response };
	};
	const stateOf = async (id: string) =>
		(await cd.promotions.list()).find(({ promotionId }) => promotionId === id);
	return { world, cd, seed, signIn, stateOf };
}

async function decide(tab: Page, name: string, reason?: string) {
	await tab.getByRole("button", { name, exact: true }).click();
	if (reason !== undefined)
		await tab.getByRole("textbox", { name: "Reason" }).fill(reason);
	await tab.locator("#apply").click();
}

const outcome = (tab: Page) => tab.locator("#outcome");
const hears = (tab: Page, text: string | RegExp) =>
	outcome(tab)
		.filter({ hasText: text })
		.waitFor()
		.catch(async (cause) => {
			throw new Error(`Heard: ${await outcome(tab).textContent()}`, { cause });
		});

async function expectAccessible(tab: Page) {
	for (const colorScheme of ["light", "dark"] as const) {
		await tab.emulateMedia({ colorScheme });
		await tab.evaluate(axe.source);
		const { violations } = await tab.evaluate(() => window.axe.run());
		expect(violations.map(({ id, nodes }) => [id, nodes[0]?.html])).toEqual([]);
	}
	expect(
		await tab.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		),
	).toBeLessThanOrEqual(0);
}

it.each([360, 1440])(
	"aborts a promotion with a reason once and shows the record at %ipx",
	async (width) => {
		const { seed, signIn, stateOf, world } = await openDelivery(width);
		const empty = await signIn("reviewer");
		await empty.tab
			.getByText("Nothing is waiting, moving or finished here yet.")
			.waitFor();
		await seed();
		const { tab } = await signIn("reviewer");
		await tab.getByRole("button", { name: `Abort ${moving}` }).click();
		await expectAccessible(tab);
		await tab.locator("#apply").click();
		expect((await stateOf(moving))?.state).toBe(PromotionState.QUEUED);
		await tab.getByRole("textbox", { name: "Reason" }).fill("error rate <5%");
		const sent = tab.waitForRequest((request) => request.method() === "POST");
		await tab.locator("#apply").click();
		const body = (await sent).postData();
		await hears(tab, `Abort recorded · ${moving}`);
		const aborted = await stateOf(moving);
		expect(aborted?.reasons.map(({ message }) => message).join()).toContain(
			"error rate <5%",
		);
		const replay = await tab.evaluate(
			async ({ body, csrf }) => {
				const response = await fetch("/v1/cd/actions/delivery", {
					method: "POST",
					headers: { "content-type": "application/json", "x-csrf-token": csrf },
					body,
				});
				return [response.status, await response.json()];
			},
			{ body, csrf },
		);
		expect(replay).toEqual([
			200,
			{ ok: true, status: "applied", verb: "abort", id: moving },
		]);
		expect(await stateOf(moving)).toEqual(aborted);
		await tab.reload();
		await tab.getByText("error rate <5%").first().waitFor();
		await expectAccessible(tab);
		expect(world.writes).toEqual([]);
	},
	30_000,
);

it("keeps an agent's action a proposal until a person decides it", async () => {
	const { seed, signIn, stateOf, cd } = await openDelivery();
	await seed();
	const agent = await signIn("assistant");
	for (let attempt = 0; attempt < 2; attempt++) {
		await decide(agent.tab, `Abort ${moving}`, "latency doubled");
		await hears(agent.tab, /^Recorded as proposal proposal_/u);
	}
	const [proposal, ...others] = await cd.deliveryActions.proposals();
	expect(others).toEqual([]);
	const id = proposal?.proposal.proposalId ?? "";
	await decide(agent.tab, `Approve ${id}`);
	await hears(agent.tab, /^Refused · /u);
	expect((await stateOf(moving))?.state).toBe(PromotionState.QUEUED);

	const { tab } = await signIn("reviewer");
	await tab.getByText("agent:assistant proposed abort of").waitFor();
	await decide(tab, `Reject ${id}`, "the alert was wrong");
	await hears(tab, `Rejected · ${id}`);
	expect(await tab.getByText("agent:assistant proposed").count()).toBe(0);
	expect((await stateOf(moving))?.state).toBe(PromotionState.QUEUED);
	expect((await cd.deliveryActions.proposals())[0]?.state).toBe("rejected");
}, 30_000);

it("rejects a waiting promotion and refuses operators of other applications and tenants", async () => {
	const { seed, signIn, stateOf, world } = await openDelivery();
	await seed();
	for (const actor of ["outsider", "foreigner", undefined] as const) {
		const { tab } = await signIn(actor);
		await tab.getByText(`Promotion ${waiting}: awaiting approval`).waitFor();
		expect(await tab.locator("[data-action], script, #decide").count()).toBe(0);
	}
	const reviewer = await signIn("reviewer");
	const { url } = await reviewer.tab.evaluate(() => ({ url: location.href }));
	for (const [actor, answer] of [
		["foreigner", "Sign in as an operator to do this. Nothing was sent."],
		["outsider", /^Refused · /u],
	] as const) {
		await reviewer.tab.goto(url);
		await reviewer.tab
			.context()
			.addCookies([{ name: "actor", value: actor, url: world.origin }]);
		await decide(reviewer.tab, `Reject ${waiting}`, "not mine");
		await hears(reviewer.tab, answer);
		await reviewer.tab
			.context()
			.addCookies([{ name: "actor", value: "reviewer", url: world.origin }]);
	}
	expect((await stateOf(waiting))?.state).toBe(
		PromotionState.AWAITING_APPROVAL,
	);
	const { tab } = await signIn("reviewer");
	await decide(tab, `Reject ${waiting}`, "wrong build");
	await hears(tab, `Rejected · ${waiting}`);
	const denials = [];
	for await (const { data } of world.runtime.store.read(
		CD_STREAMS.promotion(waiting),
	))
		if (JSON.stringify(data).includes("approval-denied")) denials.push(data);
	expect(denials).toMatchObject([
		{ emittedType: "user:reviewer — wrong build" },
	]);
}, 30_000);

it("sends a new key after a refusal and the same key after a lost answer", async () => {
	const { seed, signIn } = await openDelivery();
	await seed();
	const { tab } = await signIn("reviewer");
	const name = "Promote from origin:manifest to staging";
	const keys: string[] = [];
	const answers = [
		{ status: 503, body: {} },
		{ status: 409, body: { decision: "uncertain", remediation: "Hold" } },
		{
			status: 409,
			body: {
				ok: false,
				reasons: [{ message: "The Camp is held", remediation: "Wait." }],
			},
		},
		{ status: 200, body: { ok: true, status: "applied", id: "promo_x" } },
	];
	await tab.route("**/v1/cd/actions/delivery", async (route) => {
		keys.push(route.request().postDataJSON().idempotencyKey);
		const { status, body } = answers[keys.length - 1] ?? { status: 500 };
		await route.fulfill({ status, json: body ?? {} });
	});
	for (const answer of [
		"No answer was confirmed",
		"No answer was confirmed",
		"Refused · The Camp is held",
		"Promotion requested · promo_x",
	]) {
		await decide(tab, name);
		await hears(tab, answer);
	}
	const [first] = keys;
	expect(keys).toEqual([first, first, first, `${first}-1`]);
}, 30_000);

it("offers and accepts no action where operators cannot sign in", async () => {
	const { seed, signIn, world, stateOf } = await openDelivery();
	await seed();
	world.control.readOnly = true;
	const { tab } = await signIn("reviewer");
	await tab.getByText(`Promotion ${moving}: queued`).waitFor();
	expect(await tab.locator("[data-action], script, #decide").count()).toBe(0);
	const post = () =>
		fetch(`${world.origin}/v1/cd/actions/delivery`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: world.origin },
			body: JSON.stringify({ verb: "abort", id: moving, reason: "no" }),
		});
	expect((await post()).status).toBeGreaterThanOrEqual(400);
	world.control.readOnly = false;
	expect((await post()).status).toBe(401);
	world.control.enabled = false;
	expect((await signIn("reviewer")).response?.status()).toBe(401);
	expect((await stateOf(moving))?.state).toBe(PromotionState.QUEUED);
}, 30_000);
