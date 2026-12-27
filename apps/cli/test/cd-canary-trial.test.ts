import { setTimeout } from "node:timers/promises";
import { PromotionState } from "@hobo/cd-core";
import { readCanaryTrials } from "@hobo/cd-core/rollout";
import { expect, it, vi } from "vitest";
import { campId, canaryWorld } from "./support/cd-canary-world.js";

const DURATION_MS = 20_000;
const soon = { timeout: 45_000, interval: 250 };
const settled = { timeout: 90_000, interval: 500 };

type World = Awaited<ReturnType<typeof canaryWorld>>;

async function reading(w: World) {
	const { cd, store } = await w.open(Date.now);
	return {
		percents: async () => (await w.shifts()).map(({ percent }) => percent),
		attempts: async () =>
			(await readCanaryTrials(store, "acme", campId)).attempts,
		promotion: async () => (await cd.promotions.list({ campId }))[0]?.state,
		proposals: () => cd.deliveryActions.proposals(),
		proposal: () =>
			vi.waitFor(async () => {
				const [open] = await cd.deliveryActions.proposals();
				if (!open) throw new Error("No proposal.");
				return open.proposal;
			}, soon),
	};
}

async function heldMs(w: World) {
	const [, reduced, restored] = await w.shifts();
	return (restored?.atMs ?? 0) - (reduced?.atMs ?? 0);
}

it.concurrent("ignores a shared outage, then restores the split after a kill during the reduction and never reduces twice", async ({
	onTestFinished,
}) => {
	const w = await canaryWorld("manual", onTestFinished);
	const seen = await reading(w);
	w.faults.push({ fromMs: 0, health: "shared-dependency-outage" });
	const outage = await w.serve();
	await vi.waitFor(async () => {
		expect(await outage.trial()).toBe("watching");
	}, soon);
	await setTimeout(5_000);
	expect(await seen.proposals()).toEqual([]);
	outage.child.kill("SIGKILL");

	w.faults.push({ fromMs: 0, health: "regression" });
	const first = await w.serve();
	const { proposalId, action } = await seen.proposal();
	expect(action).toMatchObject({ verb: "canary-trial", mode: "manual" });
	expect(await seen.percents()).toEqual([5]);
	expect(await seen.attempts()).toEqual([]);
	expect(await w.hobo("cd", "status")).toContain(proposalId);

	await w.loseAcknowledgement();
	await w.hobo("cd", "approve", proposalId);
	await vi.waitFor(async () => {
		expect(await seen.percents()).toEqual([5, 0]);
	}, soon);
	first.child.kill("SIGKILL");
	await w.keepAcknowledgement();
	const second = await w.serve();
	await vi.waitFor(async () => {
		expect(await second.trial()).toBe("halted");
	}, settled);
	expect(await seen.attempts()).toMatchObject([{ state: "escalated" }]);
	expect(await seen.percents()).toEqual([5, 0, 5]);
	expect(await heldMs(w)).toBeGreaterThanOrEqual(DURATION_MS - 1000);
}, 240_000);

it.concurrent("completes one preauthorized reduction that the edge router measures both ways", async ({
	onTestFinished,
}) => {
	const w = await canaryWorld("preauthorized", onTestFinished);
	const seen = await reading(w);
	w.faults.push({ fromMs: 0, health: "regression" });
	const host = await w.serve();
	const { proposalId } = await seen.proposal();
	expect(await seen.percents()).toEqual([5]);
	await w.hobo("cd", "approve", proposalId);
	await vi.waitFor(async () => {
		expect(await host.trial()).toBe("spent");
	}, settled);
	expect(await seen.attempts()).toMatchObject([
		{ state: "completed", verified: true },
	]);
	expect(await seen.percents()).toEqual([5, 0, 5]);
	expect(await heldMs(w)).toBeLessThan(DURATION_MS + 5_000);
	await setTimeout(5_000);
	expect(await seen.percents()).toEqual([5, 0, 5]);
}, 240_000);

it.concurrent("lets an operator abort the promotion while the canary is at 0%", async ({
	onTestFinished,
}) => {
	const w = await canaryWorld("preauthorized", onTestFinished);
	const seen = await reading(w);
	w.faults.push({ fromMs: 0, health: "regression" });
	await w.serve();
	const { proposalId, action } = await seen.proposal();
	if (action.verb !== "canary-trial") throw new Error("Not a trial.");
	await w.hobo("cd", "approve", proposalId);
	await vi.waitFor(async () => {
		expect(await seen.percents()).toEqual([5, 0]);
	}, soon);
	await w.hobo("cd", "abort", action.id, "--reason", "drill");
	await vi.waitFor(async () => {
		expect(await seen.promotion()).toBe(PromotionState.FAILED);
		expect(await seen.attempts()).toMatchObject([{ state: "superseded" }]);
	}, settled);
	expect(await seen.percents()).not.toContain(100);
	expect((await seen.percents()).slice(1).every((share) => share === 0)).toBe(
		true,
	);
	expect(await w.hobo("cd", "status")).not.toContain("rollback-non-converge");
}, 240_000);
