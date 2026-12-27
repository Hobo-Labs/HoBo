import { expect, it, onTestFinished, vi } from "vitest";
import {
	campId,
	canaryWorld,
	type Health,
	refusedTrial,
	trialSubject,
} from "./support/cd-canary-world.js";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const STEP_MS = 2 * SECOND_MS;

it("reports how long a regression, provider fault, blackout and worker restart take to detect and to clear", async ({
	onTestFinished,
	annotate,
}) => {
	const w = await canaryWorld("shadow", onTestFinished);
	vi.useFakeTimers({
		toFake: ["Date"],
		now: Math.ceil(w.seededAtMs / MINUTE_MS) * MINUTE_MS,
	});
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
	const start = async () => {
		const host = await w.open(Date.now);
		const [trial] = host.canaryTrials ?? [];
		if (!trial) throw new Error("No canary trial.");
		const conductor = host.conductor([campId]);
		for (let tick = 0; tick < 4; tick++) {
			await conductor.reconcileOnce(campId, host.ctx);
			await host.cd.rollouts.tick(host.ctx);
			await host.cd.promotions.tick(host.ctx);
			advance(SECOND_MS);
		}
		const subject = await trialSubject(host);
		let observedAt = 0;
		return async (exposedAtMs = subject.exposedAtMs) => {
			if (Date.now() - observedAt >= 30 * SECOND_MS) {
				await conductor.reconcileOnce(campId, host.ctx);
				observedAt = Date.now();
			}
			return (await trial.advise({ ...subject, exposedAtMs }, host.ctx)).action;
		};
	};
	let advise = await start();
	async function until(actions: readonly string[]) {
		const from = Date.now();
		for (; Date.now() - from < 10 * MINUTE_MS; advance(untilNextRead()))
			if (actions.includes(await advise()))
				return (Date.now() - from) / SECOND_MS;
		throw new Error(`No ${actions.join(" or ")} within ten minutes`);
	}
	const untilNextRead = () => {
		const second = Date.now() % MINUTE_MS;
		return second < 2 * STEP_MS ? STEP_MS : MINUTE_MS - second;
	};
	const nextMinute = () => {
		vi.setSystemTime(Math.ceil(Date.now() / MINUTE_MS) * MINUTE_MS);
	};
	async function measured(
		health: Health,
		actions: readonly string[],
		during?: () => Promise<void>,
	) {
		nextMinute();
		w.faults.push({ fromMs: Date.now(), health });
		const from = Date.now();
		advance(STEP_MS);
		await during?.();
		await until(actions);
		const detected = (Date.now() - from) / SECOND_MS;
		if (health === "regression") {
			expect(await advise(from)).toBe("reverse");
			expect(await advise(from + 1)).toBe("hold");
			expect(await advise(Date.now() - 30 * SECOND_MS)).toBe("hold");
		}
		nextMinute();
		w.faults.push({ fromMs: Date.now(), health: "healthy" });
		return { detected, recovered: await until(["promote"]) };
	}

	advance(5 * MINUTE_MS);
	await until(["promote"]);
	const report = {
		regression: await measured("regression", ["reverse"]),
		providerFault: await measured("shared-dependency-outage", ["investigate"]),
		blackout: await measured("blackout", ["hold"]),
		workerRestart: await measured("regression", ["reverse"], async () => {
			await until(["investigate"]);
			advance(2 * MINUTE_MS);
			advise = await start();
		}),
	};
	await annotate(JSON.stringify(report), "seconds");
	expect(report).toEqual({
		regression: { detected: 302, recovered: 302 },
		providerFault: { detected: 62, recovered: 302 },
		blackout: { detected: 60, recovered: 302 },
		workerRestart: { detected: 302, recovered: 302 },
	});
}, 60_000);

it("keeps a return to 5% pending when the Station cannot confirm health", async () => {
	const w = await canaryWorld("manual", onTestFinished);
	const host = await w.open(Date.now);
	const { cd, ctx } = host;
	const { rolloutId } = await trialSubject(host);
	const trial = { rolloutId, receipt: "e".repeat(64), owned: () => true };
	await cd.rollouts.trials.reduce(
		{
			...trial,
			campId,
			durationMs: 20_000,
			deadlineAtMs: Date.now() + 20_000,
		},
		ctx,
	);
	await w.loseHealth();
	expect(await cd.rollouts.trials.restore(trial, ctx)).toBe("pending");
	const restarted = await w.open(Date.now);
	expect(await restarted.cd.rollouts.trials.restore(trial, restarted.ctx)).toBe(
		"pending",
	);
	expect((await w.shifts()).map(({ percent }) => percent)).toEqual([5, 0, 5]);
});

it.each([
	["both trial shifts", true, [5, 0, 5], [5, 0, 5, 5, 5]],
	["only the return to 5%", false, [5, 0], [5, 0, 5, 0]],
])(
	"can still roll back when the Station undoes %s",
	async (_, undone, reduced, restored) => {
		const w = await canaryWorld("manual", onTestFinished);
		const host = await w.open(Date.now);
		const { cd, ctx } = host;
		const { rolloutId } = await trialSubject(host);
		const receipt = "d".repeat(64);
		const percents = async () =>
			(await w.shifts()).map(({ percent }) => percent);

		if (undone) await w.failGate();
		await cd.rollouts.trials.reduce(
			{
				rolloutId,
				campId,
				receipt,
				durationMs: 20_000,
				deadlineAtMs: Date.now() + 20_000,
				owned: () => true,
			},
			ctx,
		);
		expect(await percents()).toEqual(reduced);
		if (!undone) await w.failGate();
		await cd.rollouts.trials.restore(
			{ rolloutId, receipt, owned: () => true },
			ctx,
		);
		expect(await percents()).toEqual(restored);
		await w.passGate();
		await cd.rollouts.rollback({ rolloutId, reason: "operator abort" }, ctx);
		expect((await percents()).at(-1)).toBe(0);
		expect((await cd.rollouts.get(rolloutId))?.status).not.toBe("failed");
	},
);

it("asks again when an approval lapses or comes from anyone but the operator, and stops at a rejection", async ({
	onTestFinished,
}) => {
	const w = await canaryWorld("preauthorized", onTestFinished);
	let skippedMs = 0;
	const host = await w.open(() => Date.now() + skippedMs);
	const [trial] = host.canaryTrials ?? [];
	if (!trial) throw new Error("No canary trial.");
	const subject = await trialSubject(host);
	const scope = "a".repeat(64);
	const incident = "b".repeat(64);
	const actions = host.cd.deliveryActions;
	const ask = () => {
		skippedMs += 6 * SECOND_MS;
		return trial.authorize(
			{
				subject,
				mode: "preauthorized",
				scope,
				incident,
			},
			{ ...host.ctx, principal: trial.agent },
		);
	};
	const decide = async (
		verb: "approve" | "reject",
		user: string,
		reason = "drill",
	) => {
		const waiting = (await actions.proposals()).filter(
			({ state }) => state === "awaiting-approval",
		);
		expect(waiting).toHaveLength(1);
		const id = waiting[0]?.proposal.proposalId ?? "";
		const decided = await actions.dispatch(
			verb === "approve" ? { verb, id } : { verb, id, reason },
			{ ...host.ctx, principal: { kind: "user", id: user } },
		);
		expect(decided.ok, JSON.stringify(decided)).toBe(true);
		return id;
	};

	expect(await ask()).toBeUndefined();
	await decide("approve", "someone-else");
	expect(await ask()).toBeUndefined();
	const approved = await decide("approve", "ops-lead");
	expect(await ask()).toMatchObject({ owner: "ops-lead", scope });
	skippedMs += 60 * MINUTE_MS;
	expect(await ask()).toBeUndefined();
	expect(await decide("reject", "ops-lead")).not.toBe(approved);
	expect(await ask()).toBe("denied");
	expect(await actions.proposals()).toHaveLength(3);
});

it.each([
	[
		"a production Camp",
		{ station: "production", trial: { camp: "edge/production" } },
		"is not a staging Camp",
	],
	["a simulated host", { simulate: true }, "simulated host"],
	[
		"a Camp without a traffic route",
		{ trial: { camp: "other/staging" } },
		"no Station traffic route",
	],
	[
		"an undeclared Camp",
		{ trial: { camp: "edge/elsewhere" } },
		"is not declared",
	],
	[
		"an operator who is also the observer",
		{ trial: { operator: "edge-router" } },
		"Declare each canary trial",
	],
	[
		"a hold longer than two minutes",
		{ trial: { durationMs: 120_001 } },
		"Declare each canary trial",
	],
])("refuses to start with a trial on %s", async (_, change, message) => {
	const refused = await refusedTrial(change);
	expect(JSON.stringify(refused)).toContain("cd-topology-invalid");
	expect(JSON.stringify(refused)).toContain(message);
});
