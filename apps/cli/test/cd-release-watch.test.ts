import { PromotionState } from "@hobo/cd-core";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { campId, canaryWorld } from "./support/cd-canary-world.js";

const SPEED = 8;
const within = (clockMinutes: number) => ({
	timeout: (clockMinutes * 60_000) / SPEED,
	interval: 250,
});
const eventSchema = z.looseObject({
	event: z.string(),
	key: z.string().optional(),
	signal: z.string().optional(),
	result: z.string().optional(),
	seconds: z.number().optional(),
});

function reported(texts: readonly string[], event: string) {
	return texts
		.flatMap((text) => text.split("\n"))
		.filter((line) => line.startsWith("{") && line.includes(`"${event}"`))
		.map((line) => eventSchema.parse(JSON.parse(line)));
}

it("takes a staging canary from incident through an approved abort to recovery, across a kill", async ({
	onTestFinished,
	annotate,
}) => {
	const w = await canaryWorld(
		"manual",
		onTestFinished,
		{ response: "supervised" },
		SPEED,
	);
	const { cd } = await w.open(w.clock);
	const percents = async () => (await w.shifts()).map(({ percent }) => percent);

	const first = await w.serve();
	await vi.waitFor(async () => {
		expect(await first.watch()).toMatch(/^watching/u);
	}, within(12));
	expect(first.output.text).not.toContain("hobo_cd_release_incident");
	const failedAtMs = w.clock();
	w.faults.push({ fromMs: failedAtMs, health: "regression" });
	const { proposalId, action } = await vi.waitFor(async () => {
		const [open] = await cd.deliveryActions.proposals();
		if (!open) throw new Error("No proposal.");
		return open.proposal;
	}, within(10));
	const askedAtMs = w.clock();
	expect(action.verb).toBe("abort");
	expect(await percents()).not.toContain(0);

	await w.hobo("cd", "approve", proposalId);
	await vi.waitFor(async () => {
		expect((await percents()).at(-1)).toBe(0);
		expect(await first.watch()).toMatch(/^recovering/u);
	}, within(6));
	first.child.kill("SIGKILL");
	await first.closed;
	const second = await w.serve();
	await vi.waitFor(async () => {
		expect(await second.watch()).toMatch(/^recovered/u);
	}, within(20));

	const texts = [first.output.text, second.output.text];
	const notices = reported(texts, "hobo_cd_release_incident");
	expect(notices.map(({ signal }) => signal)).toEqual(["application"]);
	const [ended, ...more] = reported(texts, "hobo_cd_release_incident_ended");
	expect(more).toEqual([]);
	expect(ended).toMatchObject({ signal: "application", result: "recovered" });
	const shares = await percents();
	expect(shares).not.toContain(100);
	expect(new Set(shares.slice(shares.indexOf(0)))).toEqual(new Set([0]));
	expect((await cd.promotions.list({ campId }))[0]?.state).toBe(
		PromotionState.FAILED,
	);
	expect(await cd.deliveryActions.proposals()).toMatchObject([
		{ settled: { outcome: "applied" } },
	]);
	await annotate(
		JSON.stringify({
			askedAfter: Math.round((askedAtMs - failedAtMs) / 1000),
			recoveredAfterDetection: ended?.seconds,
		}),
		"seconds",
	);
}, 360_000);
