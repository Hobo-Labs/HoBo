import { createComposedHoboCli } from "@hobo/cli";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	type LineageWorld,
	openLineageWorld,
} from "./release-lineage-world.js";

type Revision = Awaited<ReturnType<LineageWorld["settle"]>>;
type Expected = Readonly<{
	candidate: Revision;
	badge: string;
	reasons: readonly string[];
	stable?: Revision;
	failed?: boolean;
	previous?: Revision;
	restoredBy?: Revision;
}>;
let world: LineageWorld;
let browser: Browser;
beforeAll(async () => {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	[world, browser] = await Promise.all([
		openLineageWorld(),
		chromium.launch(executablePath ? { executablePath } : {}),
	]);
}, 60_000);
afterAll(async () => {
	await browser?.close();
	await world?.close();
});

type Actor = "reader" | "agent" | "outsider" | "foreigner";
function command(actor: Actor, args: readonly string[]) {
	const destination = "https://operator.example.test";
	return createComposedHoboCli({
		cdOperator: {
			credentials: {
				resolve: async () => ({
					token: JSON.stringify({ origin: destination, token: actor }),
				}),
			},
			fetch: async (input, init) => {
				const request = new Request(input, init);
				const { pathname, search } = new URL(request.url);
				return fetch(world.origin + pathname + search, {
					headers: request.headers,
					signal: request.signal,
				});
			},
		},
	}).run(["cd", ...args], { cwd: process.cwd(), env: {} });
}
const releasePath = (releaseId: string) =>
	`/v1/cd/dashboard?release=${encodeURIComponent(releaseId)}`;
async function open<T>(
	actor: Actor,
	releaseId: string,
	inspect: (page: Page, status: number | undefined) => Promise<T>,
) {
	const context = await browser.newContext({
		baseURL: world.origin,
		extraHTTPHeaders: { authorization: `Bearer ${actor}` },
		viewport: { width: 1440, height: 900 },
	});
	try {
		const page = await context.newPage();
		const response = await page.goto(releasePath(releaseId));
		return await inspect(page, response?.status());
	} finally {
		await context.close();
	}
}

const app = (name: string) => `parity-${name}`;
async function failed(name: string) {
	world.observe(name, {});
	const previous = await world.settle(
		{ app: name, version: "2.3.0", generation: 0 },
		"READY",
	);
	const candidate = await world.settle(
		{ app: name, version: "2.4.0", generation: 1 },
		"HEALTH_BREACH",
	);
	return {
		candidate,
		badge: "Failed",
		reasons: ["HEALTH_BREACH"],
		stable: previous,
		failed: true,
		previous,
	};
}
const paths = {
	async promoted(name) {
		world.observe(name, { healthy: true });
		const candidate = await world.settle(
			{ app: name, version: "2.4.0", generation: 0 },
			"READY",
		);
		return { candidate, badge: "Healthy", reasons: [], stable: candidate };
	},
	async "outside its window"(name) {
		const candidate = await world.accept({
			app: name,
			version: "2.4.0",
			generation: 0,
		});
		world.observe(name, {
			closedWindow: { planId: candidate.planId, stepIds: ["publish"] },
		});
		return { candidate, badge: "Held", reasons: ["OUTSIDE_WINDOW"] };
	},
	async denied(name) {
		world.observe(name, {});
		const candidate = await world.reject({
			app: name,
			version: "2.4.0",
			generation: 0,
		});
		return { candidate, badge: "Held", reasons: ["DENIED"] };
	},
	async "missing telemetry"(name) {
		world.observe(name, {});
		const candidate = await world.settle(
			{ app: name, version: "2.4.0", generation: 0 },
			"READY",
		);
		return {
			candidate,
			badge: "Promoted",
			reasons: ["HEALTH_UNKNOWN"],
			stable: candidate,
		};
	},
	async "failed first"(name) {
		world.observe(name, {});
		const candidate = await world.settle(
			{ app: name, version: "2.4.0", generation: 0 },
			"HEALTH_BREACH",
		);
		return {
			candidate,
			badge: "Failed",
			reasons: ["RECOVERY_UNAVAILABLE", "HEALTH_BREACH"],
			failed: true,
		};
	},
	failed,
	async reverted(name) {
		const failure = await failed(name);
		const restoredBy = await world.settle(
			{ app: name, version: "2.3.0", generation: 2, operation: "restore" },
			"READY",
		);
		return { ...failure, badge: "Recovered", stable: restoredBy, restoredBy };
	},
} satisfies Record<string, (name: string) => Promise<Expected>>;

it.each<[string, (name: string) => Promise<Expected>]>(Object.entries(paths))(
	"shows the same %s decision in the CLI and the dashboard",
	async (name, arrange) => {
		const expected = await arrange(app(name.replaceAll(" ", "-")));
		const { candidate, stable, previous, restoredBy } = expected;
		const printed = await command("reader", [
			"plans",
			"show",
			candidate.planId,
		]);
		const text = printed.stdout + printed.stderr;
		expect(printed.exitCode, text).toBe(expected.reasons.length ? 1 : 0);
		await open("reader", candidate.releaseId, async (page) => {
			const main = page.getByRole("main");
			const shown = String(await main.textContent());
			const fact = (label: string) =>
				main
					.getByRole("term")
					.filter({ hasText: new RegExp(`^${label}$`, "u") })
					.locator("xpath=following-sibling::dd");
			expect(await page.locator(".release-state").textContent()).toBe(
				expected.badge,
			);
			for (const surface of [text, shown])
				for (const fragment of [
					candidate.revision,
					...expected.reasons,
					...(restoredBy ? [restoredBy.planId] : []),
				])
					expect(surface).toContain(fragment);
			expect(await fact("Proposed revision").textContent()).toBe(
				candidate.revision,
			);
			expect(await fact("Stable revision").textContent()).toBe(
				stable ? `${stable.version} · ${stable.revision}` : "None verified",
			);
			expect(text).toContain(
				stable
					? `Stable ${stable.version} ${stable.revision} release ${stable.releaseId}`
					: "Stable none verified",
			);
			expect(await fact("Failure reason").count()).toBe(
				expected.failed ? 1 : 0,
			);
			if (previous) {
				expect(await fact("Previous healthy").textContent()).toBe(
					`${previous.version} · ${previous.revision}`,
				);
				expect(
					await fact("Previous healthy").getByRole("link").getAttribute("href"),
				).toBe(releasePath(previous.releaseId));
				expect(text).toContain(`hobo cd releases show ${previous.releaseId}`);
			}
			for (const width of [1440, 360]) {
				await page.setViewportSize({ width, height: 900 });
				expect(
					await page.evaluate(
						() => document.documentElement.scrollWidth - window.innerWidth,
					),
				).toBeLessThanOrEqual(0);
			}
		});
	},
	30_000,
);

it("explains a closed window or a failure only on its own target", async () => {
	const name = app("targets");
	world.observe(name, {});
	const failure = await world.settle(
		{
			app: name,
			version: "2.4.0",
			generation: 0,
			alsoTo: ["region-closed", "region-open"],
		},
		"HEALTH_BREACH",
	);
	world.observe(name, {
		closedWindow: { planId: failure.planId, stepIds: ["region-closed"] },
	});
	const { stderr } = await command("reader", ["plans", "show", failure.planId]);
	expect(
		stderr
			.split(/^Target /mu)
			.map((part) => part.includes("Held OUTSIDE_WINDOW")),
	).toEqual([false, false, true, false]);
	await open("reader", failure.releaseId, async (page) => {
		const stages = page.locator(".stage");
		expect(await stages.locator(".release-state").allTextContents()).toEqual([
			"Failed",
			"Held",
			"Pending",
		]);
		expect(await stages.locator("p").allTextContents()).toEqual([
			"This revision failed its health policy. No previous healthy revision is recorded. · RECOVERY_UNAVAILABLE, HEALTH_BREACH",
			"The change window is closed. Wait for it to open. · OUTSIDE_WINDOW",
			"Awaiting a provider observation. Check the step timeline.",
		]);
	});
}, 30_000);

async function rows(releaseId: string) {
	return open("reader", releaseId, async (page) => {
		const stages = page.locator(".stage");
		const states = await stages.locator(".release-state").allTextContents();
		const messages = await stages.locator("p").allTextContents();
		return states.map((state, index) => `${state}: ${messages[index]}`);
	});
}

it("names the step hold, the unhealthy target, drift and a refused recovery where they apply", async () => {
	const name = app("holds");
	const rollout = { app: name, version: "2.4.0" };
	world.observe(name, {});
	const stopped = await world.settle({ ...rollout, generation: 0 }, "POLICY");
	expect(await rows(stopped.releaseId)).toEqual([
		"Held: The release policy holds this step. Review the plan.",
	]);

	const sampled = app("sampled");
	world.observe(sampled, { unhealthy: true });
	const { releaseId } = await world.accept({
		...rollout,
		app: sampled,
		generation: 0,
		alsoTo: ["region-open"],
	});
	expect(await rows(releaseId)).toEqual([
		"Failed: Unhealthy. Halt exposure and review recovery. · HEALTH_BREACH",
		"Pending: Awaiting a provider observation. Check the step timeline.",
	]);

	const drifted = app("drifted");
	const promoted = await world.settle(
		{ ...rollout, app: drifted, generation: 0 },
		"READY",
	);
	world.observe(drifted, { liveRevision: "changed-at-provider" });
	expect(await rows(promoted.releaseId)).toEqual([
		"Held: The current revision differs. Verify the destination. · HEALTH_UNKNOWN",
	]);

	const { candidate } = await failed(app("unretained"));
	world.observe(app("unretained"), { reasons: ["RECOVERY_UNAVAILABLE"] });
	expect(await rows(candidate.releaseId)).toEqual([
		"Failed: This revision failed its health policy. The previous healthy revision cannot be restored. · RECOVERY_UNAVAILABLE, HEALTH_BREACH",
	]);
}, 30_000);

it("gives the same way out of an unknown outcome in the CLI and the dashboard", async () => {
	const interrupt = async (name: string, setId?: string) => {
		world.observe(app(name), {});
		return world.interrupt(
			{ app: app(name), version: "2.4.0", generation: 0 },
			setId,
		);
	};
	const text = async (planId: string) => {
		const printed = await command("reader", ["plans", "show", planId]);
		expect(printed.exitCode).toBe(3);
		return printed.stdout + printed.stderr;
	};
	const unset = await interrupt("unset");
	expect(await rows(unset.releaseId)).toEqual([
		"Held: The result of this step is unknown, and this plan cannot run again. Check what the destination serves, then propose a new plan. · UNKNOWN_OUTCOME",
	]);
	expect(await text(unset.planId)).not.toContain("hobo cd rollback");

	const setId = "set_0123456789abcdef";
	const kept = await interrupt("kept", setId);
	const keep = `hobo cd rollback --camp production --to ${setId} --reason unknown-outcome --idempotency-key keep-${kept.operationId}`;
	expect(await rows(kept.releaseId)).toEqual([
		`Held: The result of this step is unknown, and this plan cannot run again. Check what the destination serves. Run this on the CD host, then propose a new plan: ${keep} · UNKNOWN_OUTCOME`,
	]);
	expect(await text(kept.planId)).toContain(
		`On the CD host: ${keep}\nThen propose a new plan.`,
	);
}, 30_000);

it("says that nothing was sent when the host stopped before it started a plan", async () => {
	const name = app("abandoned");
	world.observe(name, {});
	const stopped = await world.abandon({
		app: name,
		version: "2.4.0",
		generation: 0,
	});

	expect(await rows(stopped.releaseId)).toEqual([
		"Held: The host stopped before it sent anything. Nothing changed. Propose a new plan.",
	]);
	const printed = await command("reader", [
		"operations",
		"show",
		stopped.operationId,
	]);
	expect(printed.exitCode).toBe(1);
	expect(printed.stderr).toContain(
		"The host sent nothing. Propose a new plan.",
	);
	expect(printed.stdout + printed.stderr).not.toContain("hobo cd rollback");
}, 30_000);

it("marks an open failed release stale when another release restores its target", async () => {
	const name = app("watched");
	const { candidate } = await failed(name);
	await open("reader", candidate.releaseId, async (page) => {
		const monitor = page.locator("#monitor");
		await expect
			.poll(() => monitor.textContent(), { timeout: 10_000 })
			.toContain("Connected");
		await world.settle(
			{ app: name, version: "2.3.0", generation: 2, operation: "restore" },
			"READY",
		);
		await expect
			.poll(() => monitor.textContent(), { timeout: 10_000 })
			.toContain("Stale");
		await page.reload();
		expect(await page.locator(".release-state").textContent()).toBe(
			"Recovered",
		);
	});
}, 30_000);

it("keeps an open release page current while other releases settle without changing it", async () => {
	const name = app("replayed");
	const unrelated = app("unrelated");
	world.observe(unrelated, {});
	const { previous } = await failed(name);
	await open("reader", previous.releaseId, async (page) => {
		const monitor = page.locator("#monitor");
		await expect
			.poll(() => monitor.textContent(), { timeout: 10_000 })
			.toContain("Connected");
		const reread = page.waitForResponse(
			(response) => response.request().resourceType() === "fetch",
		);
		await world.settle(
			{ app: unrelated, version: "1.0.0", generation: 0 },
			"READY",
		);
		await (await reread).finished();
		expect(await monitor.textContent()).toContain("Connected");
		await world.settle({ app: name, version: "2.5.0", generation: 2 }, "READY");
		await expect
			.poll(() => monitor.textContent(), { timeout: 10_000 })
			.toContain("Stale");
	});
	expect((await rows(previous.releaseId))[0]).toMatch(/^Pending: /u);
}, 30_000);

it("offers a proposal-only agent no promotion and shows other scopes nothing", async () => {
	const name = app("scope");
	world.observe(name, {});
	const { releaseId, planId, revision } = await world.accept({
		app: name,
		version: "2.4.0",
		generation: 0,
	});
	const show = ["plans", "show", planId];
	expect((await command("reader", show)).stderr).toContain(
		"Next actions execute",
	);
	const agent = await command("agent", show);
	expect(agent.stderr).toContain(revision);
	expect(agent.stderr).not.toContain("Next actions");
	await open("agent", releaseId, async (page) => {
		const main = page.getByRole("main");
		expect(await main.textContent()).toContain(revision);
		expect(await main.textContent()).toContain("Next actionsNone");
		expect(await main.locator("form, button, input, select").count()).toBe(0);
	});
	for (const [actor, status] of [
		["outsider", 404],
		["foreigner", 401],
	] as const) {
		const refused = await command(actor, show);
		expect(refused.exitCode).toBe(1);
		await open(actor, releaseId, async (page, answered) => {
			expect(answered).toBe(status);
			for (const surface of [
				refused.stdout + refused.stderr,
				await page.content(),
			])
				for (const secret of [name, revision, "2.4.0"])
					expect(surface).not.toContain(secret);
		});
	}
}, 30_000);
