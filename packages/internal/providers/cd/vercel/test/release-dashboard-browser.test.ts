import axe from "axe-core";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Locator,
	type Page,
} from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { REVIEW_PATH } from "../src/index.js";
import {
	type Actor,
	csrf,
	type OperatorWorld,
	type OperatorWorldOptions,
	openOperatorWorld,
	predecessor,
	principals,
	proof,
	revision,
	verbs,
	version,
} from "./operator-world.js";

declare global {
	interface Window {
		axe: typeof axe;
	}
}
type Verb = (typeof verbs)[number];
const DASHBOARD = "/v1/cd/dashboard";
const widths = [360, 1440] as const;
const id = "sha256:[0-9a-f]{64}";
const receipt = z.object({
	decision: z.string(),
	reason: z.string(),
	remediation: z.string(),
	operationId: z.string().optional(),
});

let browser: Browser;
beforeAll(async () => {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	browser = await chromium.launch(executablePath ? { executablePath } : {});
}, 60_000);
afterAll(() => browser?.close());

const actorOf = (verb: Verb): Actor =>
	verb === "approve" || verb === "reject" ? "reviewer" : "proposer";
const label = (verb: Verb) =>
	verb.charAt(0).toUpperCase() + verb.slice(1).replaceAll("-", " ");

async function withWorld(
	options: OperatorWorldOptions,
	width: number,
	run: (
		world: OperatorWorld,
		signIn: (actor: Actor) => Promise<Page>,
	) => Promise<void>,
) {
	const world = await openOperatorWorld(options);
	world.control.enabled = true;
	const contexts: BrowserContext[] = [];
	const problems: string[] = [];
	try {
		await run(world, async (actor) => {
			const context = await browser.newContext({
				baseURL: world.origin,
				viewport: { width, height: 900 },
			});
			contexts.push(context);
			context.setDefaultTimeout(20_000);
			await context.addCookies([
				{ name: "actor", value: actor, url: world.origin },
			]);
			const page = await context.newPage();
			page.on("pageerror", (error) => problems.push(error.message));
			page.on("dialog", (dialog) => problems.push(dialog.message()));
			return page;
		});
		expect(problems).toEqual([]);
	} finally {
		await Promise.all(contexts.map((context) => context.close()));
		await world.close();
	}
}

async function expectAccessible(page: Page) {
	for (const colorScheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme });
		await page.evaluate(axe.source);
		const { violations } = await page.evaluate(() => window.axe.run());
		expect(
			violations
				.filter((v) => v.impact === "serious" || v.impact === "critical")
				.map((v) => [v.id, v.nodes.map((node) => node.target)]),
		).toEqual([]);
	}
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth - window.innerWidth,
		),
	).toBeLessThanOrEqual(0);
}

const visibleText = async (target: Locator) =>
	(await target.allInnerTexts()).join("\n");
const statusLine = (page: Page) => page.locator("#status");
const announced = async (page: Page, pattern: RegExp) => {
	const line = page.getByRole("status").filter({ hasText: pattern });
	await line
		.first()
		.waitFor()
		.catch(async (cause) => {
			const seen = await page.getByRole("status").allInnerTexts();
			throw new Error(`Expected ${pattern}, but heard ${seen.join(" | ")}`, {
				cause,
			});
		});
	return visibleText(line.first());
};
const picker = (page: Page) =>
	page.getByRole("combobox", { name: "Available actions" });

async function openReview(page: Page) {
	await page.goto(REVIEW_PATH);
	await announced(page, /Choose an action|No actions available|unavailable/u);
}

async function switchOperator(page: Page, actor: Actor) {
	await page
		.context()
		.addCookies([
			{ name: "actor", value: actor, url: new URL(page.url()).origin },
		]);
	await openReview(page);
}

async function facts(page: Page) {
	const region = page.getByRole("region", { name: "Selected release" });
	const names = await region.getByRole("term").allInnerTexts();
	const values = await region.getByRole("definition").allInnerTexts();
	return Object.fromEntries(names.map((name, i) => [name, values[i]]));
}

const button = (page: Page, step: "Confirm" | "Preview", verb: Verb) =>
	page.getByRole("button", {
		name: `${step} ${label(verb).toLowerCase()} · ${version}`,
	});

async function choose(page: Page, verb: Verb) {
	const option = picker(page)
		.getByRole("option")
		.filter({ hasText: new RegExp(`^${label(verb)} ·`, "u") });
	const text = await visibleText(option);
	await picker(page).selectOption({ label: text });
}

async function select(page: Page, verb: Verb) {
	await choose(page, verb);
	if (verb !== "inspect-source")
		await page.getByRole("textbox", { name: "Reason" }).fill("Review release");
	if (verb === "propose") {
		await button(page, "Preview", verb).click();
		await announced(page, /then confirm\.$|refuse this proposal\.$/u);
	}
	return button(page, "Confirm", verb);
}

async function postAction(
	page: Page,
	verb: Verb,
	command: z.infer<typeof commandSchema>,
) {
	const answer = await page.evaluate(
		async ({ verb, command, csrf }) => {
			const response = await fetch(`/v1/cd/actions/${verb}`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-csrf-token": csrf },
				body: JSON.stringify(command),
			});
			return response.text();
		},
		{ verb, command, csrf },
	);
	return receipt.parse(JSON.parse(answer));
}

const commandSchema = z.looseObject({
	verb: z.enum(verbs),
	app: z.string(),
	subjectId: z.string(),
	idempotencyKey: z.string().optional(),
	reason: z.string().optional(),
});

function captureCommands(page: Page) {
	const sent: z.infer<typeof commandSchema>[] = [];
	page.on("request", (request) => {
		if (
			request.method() === "POST" &&
			!request.url().endsWith("/preview-proposal")
		)
			sent.push(commandSchema.parse(request.postDataJSON()));
	});
	return sent;
}

const field = (page: Page, name: string) =>
	page
		.getByRole("term")
		.filter({ hasText: new RegExp(`^${name}$`, "u") })
		.locator("xpath=following-sibling::dd");

describe.concurrent.each(widths)(
	"the operator dashboard at %i px",
	{
		timeout: 60_000,
	},
	(width) => {
		it("answers four reads and eleven actions, and withholds each from a wrong scope", async () => {
			await withWorld(
				{ governedProposals: true },
				width,
				async (world, signIn) => {
					const { ids, writes } = world;
					const pages = {
						proposer: await signIn("proposer"),
						reviewer: await signIn("reviewer"),
						outsider: await signIn("outsider"),
					};
					const { proposer, outsider } = pages;
					const reads = [
						{
							page: `${DASHBOARD}?view=releases`,
							api: "releases",
							identity: ids.releaseId,
						},
						{
							page: `${DASHBOARD}?release=${ids.releaseId}`,
							api: `releases/${ids.releaseId}`,
							identity: ids.releaseId,
						},
						{
							page: `${DASHBOARD}?release=${ids.releaseId}`,
							api: `plans/${ids.planDigest}`,
							identity: ids.planDigest,
						},
						{
							page: `${DASHBOARD}?release=${ids.releaseId}`,
							api: `operations/${ids.operationId}`,
							identity: ids.operationId,
						},
					];
					for (const [index, read] of reads.entries()) {
						await proposer.goto(read.page);
						await proposer
							.getByRole("heading", { name: "Application releases" })
							.waitFor();
						expect(await visibleText(proposer.getByRole("main"))).toContain(
							read.identity,
						);
						if (index > 0) {
							expect(
								await visibleText(field(proposer, "Proposed revision")),
							).toBe(revision);
							expect(await visibleText(field(proposer, "Next actions"))).toBe(
								"approve, reject",
							);
							expect(await visibleText(field(proposer, "Operation"))).toBe(
								ids.operationId,
							);
						}
						await outsider.goto(read.page);
						const withheld = await visibleText(outsider.getByRole("main"));
						for (const secret of Object.values(ids))
							expect(withheld).not.toContain(secret);
						expect(withheld).toContain(
							index === 0
								? "No releases in this view."
								: "This release view is unavailable.",
						);
						const direct = await outsider.request.get(`/v1/cd/${read.api}`);
						expect(direct.status(), read.api).toBe(index === 0 ? 200 : 404);
						expect(await direct.text()).not.toContain(read.identity);
					}
					await proposer.goto(`${DASHBOARD}?view=releases`);
					await expectAccessible(proposer);
					await proposer.goto(`${DASHBOARD}?release=${ids.releaseId}`);
					await expectAccessible(proposer);
					await expectAccessible(outsider);

					await openReview(outsider);
					expect(await visibleText(statusLine(outsider))).toBe(
						"No actions available for this session.",
					);
					expect(await picker(outsider).count()).toBe(0);
					await expectAccessible(outsider);
					for (const verb of verbs) {
						const actor = actorOf(verb);
						const page = actor === "reviewer" ? pages.reviewer : proposer;
						const sent = captureCommands(page);
						const before = writes.length;
						await openReview(page);
						const confirm = await select(page, verb);
						const reviewed = await facts(page);
						expect(reviewed.Members).toBe(`web · ${revision}`);
						expect(reviewed.Targets).toContain(ids.targetId);
						expect(reviewed.Evidence).toBe(proof);
						expect(reviewed.Generation).toBe(
							verb === "inspect-source" ? undefined : "1",
						);
						if (verb === "propose") {
							expect(reviewed.Plan).toBe(ids.planDigest);
							expect(reviewed.Policy).toBe(proof);
							expect(reviewed.Predecessor).toMatch(new RegExp(`^${id}$`, "u"));
							await expectAccessible(page);
						}
						if (verb === "approve") await expectAccessible(page);
						await confirm.click();
						const text = await announced(page, /^(ACCEPTED|INSPECTED|Action)/u);
						const command = sent[0];
						if (!command) throw new Error("The dashboard sent no command");
						const api = await postAction(page, verb, command);
						expect(sent, verb).toHaveLength(2);
						if (verb === "inspect-source") {
							expect(text).toBe(
								`INSPECTED · ${version} · ${proof}. ${api.remediation}`,
							);
							expect(api.reason).toBe("INSPECTED");
							expect(writes).toHaveLength(before);
						} else {
							expect(api.reason, verb).toBe("ACCEPTED");
							expect(text).toBe(
								`ACCEPTED · ${label(verb)} · ${version} · ${api.operationId}. Awaiting observation.`,
							);
							expect(writes.slice(before)).toEqual([
								{
									verb,
									actor: principals[actor],
									operationId: api.operationId,
								},
							]);
						}
						const foreign = await postAction(outsider, verb, command);
						expect(foreign, verb).toMatchObject({
							decision: "denied",
							reason: "DENIED",
						});
						expect(JSON.stringify(foreign)).not.toMatch(new RegExp(id, "u"));
					}
					expect(writes).toHaveLength(10);
					const assistant = await signIn("assistant");
					await assistant.goto(`${DASHBOARD}?release=${ids.releaseId}`);
					expect(await visibleText(assistant.getByRole("main"))).toContain(
						ids.planDigest,
					);
					expect(
						await assistant
							.getByRole("main")
							.locator("form, button, input, select")
							.count(),
					).toBe(0);
					await openReview(assistant);
					await (await select(assistant, "propose")).click();
					expect(await announced(assistant, /^ACCEPTED/u)).toContain(
						String(writes[10]?.operationId),
					);
					expect(writes[10]?.actor).toEqual(principals.assistant);
					expect(writes).toHaveLength(11);
					const audit = await world.audit();
					for (const type of [
						"release.CommandClaimed",
						"release.CommandDecided",
					])
						expect(
							audit
								.filter((event) => event.type === type)
								.map(({ actor, operationId }) => ({ actor, operationId })),
						).toEqual(
							writes.map(({ actor, operationId }) => ({ actor, operationId })),
						);
				},
			);
		});

		it("completes propose, review, execute, explain and recover by keyboard alone", async () => {
			await withWorld(
				{ governedProposals: true },
				width,
				async (world, signIn) => {
					const { ids, writes } = world;
					const proposer = await signIn("proposer");
					const reviewer = await signIn("reviewer");
					async function tabTo(page: Page, target: Locator) {
						for (let press = 0; press < 40; press++) {
							if (
								(await target.count()) === 1 &&
								(await target.evaluate(
									(node) => node === document.activeElement,
								))
							)
								return;
							await page.keyboard.press("Tab");
						}
						throw new Error("The keyboard never reached the control");
					}
					async function confirmByKeyboard(page: Page, verb: Verb) {
						const before = writes.length;
						await tabTo(
							page,
							page.getByRole("link", { name: "Review actions" }),
						);
						await page.keyboard.press("Enter");
						await announced(page, /Choose an action/u);
						await tabTo(page, picker(page));
						await page.keyboard.type(label(verb));
						await announced(page, /Review this selection before confirming/u);
						await tabTo(page, page.getByRole("textbox", { name: "Reason" }));
						await page.keyboard.type("Reviewed at the keyboard");
						if (verb === "propose") {
							await tabTo(page, button(page, "Preview", verb));
							await page.keyboard.press("Enter");
							await announced(page, /^Preview ready/u);
							expect(writes).toHaveLength(before);
						}
						await tabTo(page, button(page, "Confirm", verb));
						await page.keyboard.press("Enter");
						const text = await announced(page, /^ACCEPTED/u);
						expect(
							await statusLine(page).evaluate(
								(node) => node === document.activeElement,
							),
						).toBe(true);
						expect(writes.slice(before)).toHaveLength(1);
						expect(text).toContain(String(writes.at(-1)?.operationId));
						await expectAccessible(page);
					}
					async function openRelease(page: Page) {
						await tabTo(
							page,
							page.getByRole("link", { name: "Releases", exact: true }),
						);
						await page.keyboard.press("Enter");
						await page.waitForURL(/view=releases/u);
						await tabTo(
							page,
							page.getByRole("link", { name: `shop · ${version}` }),
						);
						await page.keyboard.press("Enter");
						await page.waitForURL(/release=/u);
						await announced(page, /Connected/u);
					}
					for (const page of [proposer, reviewer]) {
						await page.goto(DASHBOARD);
						await openRelease(page);
					}
					expect(await visibleText(field(reviewer, "Next actions"))).toBe(
						"approve, reject",
					);
					await confirmByKeyboard(proposer, "propose");
					await confirmByKeyboard(reviewer, "approve");
					await openRelease(proposer);
					expect(await visibleText(field(proposer, "Next actions"))).toBe(
						"execute",
					);
					await confirmByKeyboard(proposer, "execute");
					await announced(proposer, /accepted · Health healthy/u);
					await openRelease(proposer);
					expect(await visibleText(field(proposer, "Operation"))).toBe(
						writes.at(-1)?.operationId,
					);
					expect(await visibleText(field(proposer, "Recovery"))).toBe(
						"Eligible · restore",
					);
					await tabTo(
						proposer,
						proposer.locator("summary", { hasText: "Target and evidence" }),
					);
					await proposer.keyboard.press("Enter");
					expect(await visibleText(field(proposer, "Target"))).toBe(
						ids.targetId,
					);
					await confirmByKeyboard(proposer, "recover");
					await announced(proposer, /accepted · Health healthy/u);
					await openRelease(proposer);
					expect(await visibleText(proposer.getByRole("main"))).toContain(
						"Recovered",
					);
					expect(await visibleText(field(proposer, "Current"))).toBe(
						predecessor,
					);
					expect(writes.map(({ verb, actor }) => [verb, actor.id])).toEqual([
						["propose", "proposer"],
						["approve", "reviewer"],
						["execute", "proposer"],
						["recover", "proposer"],
					]);
				},
			);
		});

		it("turns double submits, stale pages, lost sessions and replays into one write or none", async () => {
			await withWorld(
				{ offerSelfApproval: true },
				width,
				async (world, signIn) => {
					const { control, writes } = world;
					const page = await signIn("proposer");
					const sent = captureCommands(page);
					await openReview(page);
					await (await select(page, "pause")).dblclick();
					await announced(page, /^ACCEPTED/u);
					expect(sent).toHaveLength(1);
					expect(writes).toHaveLength(1);

					const twin = await signIn("proposer");
					await Promise.all([openReview(page), openReview(twin)]);
					const both = [
						await select(page, "execute"),
						await select(twin, "execute"),
					];
					await Promise.all(both.map((button) => button.click()));
					const answers = await Promise.all(
						[page, twin].map((tab) => announced(tab, /^ACCEPTED/u)),
					);
					expect(answers[0]).toBe(answers[1]);
					expect(writes).toHaveLength(2);

					await openReview(page);
					const beforeChange = await select(page, "retry");
					control.version++;
					await beforeChange.click();
					expect(await announced(page, /discarded/u)).toContain(
						"Changed fields · Generation.",
					);
					await expectAccessible(page);
					const racing = await select(page, "retry");
					await page.route("**/v1/cd/actions/retry", async (route) => {
						control.version++;
						await route.continue();
					});
					await racing.click();
					await announced(page, /discarded/u);
					expect(writes).toHaveLength(2);

					await page.goto(`${DASHBOARD}?release=${world.ids.releaseId}`);
					await announced(page, /Connected/u);
					await world.attachEvidence();
					expect(await announced(page, /^Stale/u)).toBe(
						"Stale · Refresh to check for changes.",
					);

					await openReview(page);
					await (await select(page, "approve")).click();
					expect(await announced(page, /declined/u)).toBe(
						"Action declined · SELF_APPROVAL. Use an independent approver outside the proposal delegation chain.",
					);
					await expectAccessible(page);
					const reviewer = await signIn("reviewer");
					const approvals = captureCommands(reviewer);
					await openReview(reviewer);
					await (await select(reviewer, "approve")).click();
					await announced(reviewer, /^ACCEPTED/u);
					const approval = approvals[0];
					if (!approval) throw new Error("The reviewer sent no approval");
					expect(writes).toHaveLength(3);
					for (const actor of ["proposer", "assistant"] as const)
						expect(
							(await postAction(await openAs(actor), "approve", approval))
								.decision,
							actor,
						).toBe("denied");
					async function openAs(actor: Actor) {
						const other = await signIn(actor);
						await openReview(other);
						return other;
					}
					const foreigner = await signIn("foreigner");
					for (const path of [`${DASHBOARD}?view=releases`, REVIEW_PATH]) {
						const answer = await foreigner.goto(path);
						expect(answer?.status(), path).toBe(401);
						expect(await foreigner.content()).not.toContain("sha256:");
					}
					expect(
						(await postAction(foreigner, "approve", approval)).reason,
					).toBe("UNAUTHENTICATED");
					const assistant = await openAs("assistant");
					await (await select(assistant, "execute")).click();
					expect(await announced(assistant, /declined/u)).toContain("DENIED");
					control.refusal = "APPROVAL_REQUIRED";
					await openReview(page);
					await (await select(page, "recover")).click();
					expect(await announced(page, /declined/u)).toBe(
						"Action declined · APPROVAL_REQUIRED. Request independent approval for this plan and scope.",
					);
					control.refusal = undefined;
					expect(writes).toHaveLength(3);

					await openReview(page);
					const abandoned = await select(page, "resume");
					control.active = false;
					await abandoned.click();
					expect(await announced(page, /cleared/u)).toBe(
						"Confirmation cleared. Refresh to check the operator session.",
					);
					expect(await visibleText(page.getByRole("main"))).not.toContain(
						"sha256:",
					);
					expect(writes).toHaveLength(3);

					control.active = true;
					await openReview(page);
					const interrupted = await select(page, "resume");
					control.onWrite = () => {
						control.active = false;
					};
					await interrupted.click();
					await announced(page, /^UNKNOWN_OUTCOME/u);
					expect(writes).toHaveLength(4);
					control.active = true;
					control.onWrite = () => undefined;
					await openReview(page);
					await (await select(page, "resume")).click();
					expect(await announced(page, /^ACCEPTED/u)).toContain(
						String(writes.at(-1)?.operationId),
					);
					expect(writes).toHaveLength(4);

					await openReview(page);
					const ungoverned = await select(page, "propose");
					expect(await visibleText(statusLine(page))).toBe(
						"No preview · INSUFFICIENT_EVIDENCE. Obtain fresh evidence for the exact subject. A host that requires a preview will refuse this proposal.",
					);
					expect(writes).toHaveLength(4);
					await ungoverned.click();
					await announced(page, /^ACCEPTED/u);
					expect(writes).toHaveLength(5);

					control.hostileVersion = '2.4.0"><img src=x onerror=alert(1)>';
					await page.goto(REVIEW_PATH);
					expect(await announced(page, /unavailable/u)).toBe(
						"Review unavailable. Check your session and refresh.",
					);
					expect(await page.locator("img").count()).toBe(0);
				},
			);
		});

		it("binds a proposal to the evidence on screen and replays it when its outcome is unknown", async () => {
			await withWorld(
				{ governedProposals: true },
				width,
				async (world, signIn) => {
					const { control, writes } = world;
					const page = await signIn("proposer");
					const sent = captureCommands(page);
					await openReview(page);
					control.evidenceDown = true;
					await choose(page, "propose");
					const reason = page.getByRole("textbox", { name: "Reason" });
					await reason.fill("Review release");
					await button(page, "Preview", "propose").click();
					expect(await announced(page, /declined/u)).toBe(
						"Action declined · UNAVAILABLE. Restore the required service and inspect the operation before continuing.",
					);
					expect(sent).toHaveLength(0);
					control.evidenceDown = false;

					await openReview(page);
					const outdated = await select(page, "propose");
					control.pendingApprovals = 1;
					await outdated.click();
					await announced(page, /discarded/u);
					expect(writes).toHaveLength(0);
					control.pendingApprovals = 0;

					await openReview(page);
					const interrupted = await select(page, "propose");
					control.onWrite = () => {
						control.active = false;
					};
					await interrupted.click();
					await announced(page, /^UNKNOWN_OUTCOME/u);
					expect(writes).toHaveLength(1);
					control.active = true;
					control.onWrite = () => undefined;
					control.version++;
					await switchOperator(page, "reviewer");
					await choose(page, "propose");
					expect(await button(page, "Preview", "propose").count()).toBe(1);
					await switchOperator(page, "proposer");
					await choose(page, "propose");
					await announced(page, /no confirmed outcome/u);
					expect(await facts(page)).toMatchObject({
						Generation: "1",
						Source: revision,
					});
					expect(await reason.inputValue()).toBe("Review release");
					expect(await reason.isEditable()).toBe(false);
					await expectAccessible(page);
					await button(page, "Confirm", "propose").click();
					expect(await announced(page, /^ACCEPTED/u)).toContain(
						String(writes[0]?.operationId),
					);
					expect(writes).toHaveLength(1);
					expect(sent.at(-1)).toEqual(sent.at(-2));

					await openReview(page);
					await choose(page, "propose");
					expect(await button(page, "Preview", "propose").count()).toBe(1);
					const discard = page.getByRole("button", {
						name: "Discard saved proposal",
					});
					expect(await discard.count()).toBe(0);
					await openReview(page);
					const refused = await select(page, "propose");
					control.evidenceDown = true;
					await refused.click();
					await announced(page, /^Outcome unknown/u);
					control.evidenceDown = false;
					await openReview(page);
					await choose(page, "propose");
					await discard.click();
					expect(await reason.inputValue()).toBe("");
					expect(await button(page, "Preview", "propose").count()).toBe(1);
					expect(writes).toHaveLength(1);
				},
			);
		});
	},
);
