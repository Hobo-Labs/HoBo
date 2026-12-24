import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { repoPath } from "@hobo/repo-root";
import { expect, it } from "vitest";
import { replayCheckoutEvidence } from "../checkout-evidence.js";
import type { CheckoutEvidence } from "../src/_generated/cue/checkout_evidence/types.js";
import { checkoutEvidence } from "./fixtures/checkout-evidence.js";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

it("replays the choice, shift, refusal and canary recovery without any network module", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-checkout-evidence-"));
	try {
		const file = join(directory, "checkout.json");
		await writeFile(file, JSON.stringify(checkoutEvidence()));
		const { stdout } = await promisify(execFile)(process.execPath, [
			"--import",
			repoPath(import.meta.url, "scripts/lib/ts-loader.mts"),
			"--import",
			local("./fixtures/no-network.mts"),
			local("../checkout-replay.ts"),
			file,
		]);
		const replay: ReturnType<typeof replayCheckoutEvidence> =
			JSON.parse(stdout);
		expect(replay).toMatchObject({
			mode: "offline-replay",
			execution: "local",
			billedMicros: null,
			runDate: "2026-12-24",
		});
		expect(replay.budget.steps.map(({ kind }) => kind)).toEqual([
			"decision",
			"decision",
			"route",
			"health",
			"route",
			"health",
			"route",
			"health",
			"refusal",
			"decision",
		]);
		expect(replay.recovery.steps.slice(-5)).toMatchObject([
			{ kind: "route", cloudflarePercent: 50 },
			{ kind: "fault", recoveryMs: 60 },
			{ kind: "health", host: "Cloudflare", healthy: false },
			{ kind: "route", cloudflarePercent: 0 },
			{ kind: "health", host: "AWS", healthy: true },
		]);
		for (const { totals, stages } of [replay.budget, replay.recovery])
			for (const field of ["requests", "aws", "cloudflare", "failed"] as const)
				expect(stages.reduce((sum, stage) => sum + stage[field], 0)).toBe(
					totals[field],
				);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

it.each<{
	readonly fact: string;
	readonly alter: (evidence: CheckoutEvidence) => void;
}>([
	{
		fact: "totals",
		alter: ({ budget }) => {
			budget.totals.requests++;
		},
	},
	{
		fact: "totals",
		alter: ({ budget }) => {
			budget.requests.splice(0, 1);
		},
	},
	{
		fact: "net prices",
		alter: ({ budget }) => {
			for (const { offers } of budget.decisions)
				for (const offer of offers) offer.netMicros++;
		},
	},
	{
		fact: "routing decisions",
		alter: ({ budget }) => {
			for (const decision of budget.decisions) decision.capMicros = 9_000_000;
		},
	},
	{
		fact: "route changes",
		alter: ({ recovery }) => {
			recovery.run.routes.pop();
		},
	},
	{
		fact: "health checks",
		alter: ({ recovery }) => {
			for (const check of recovery.run.health) check.healthy = true;
		},
	},
	{
		fact: "requests",
		alter: ({ budget }) => {
			for (const refusal of budget.refusals) refusal.atMs = 250;
		},
	},
	{
		fact: "routing decisions",
		alter: ({ recovery }) => {
			recovery.run.decisions = [];
		},
	},
	{
		fact: "routing decisions",
		alter: ({ recovery: { run } }) => {
			run.decisions.push(...run.decisions.slice(-1));
		},
	},
	{
		fact: "routing decisions",
		alter: ({ budget }) => {
			for (const decision of budget.decisions.slice(1, 2)) decision.atMs = 350;
		},
	},
	{
		fact: "requests",
		alter: ({ budget }) => {
			for (const request of budget.requests.slice(2, 3))
				request.stage = "ramp-100";
		},
	},
	{
		fact: "requests",
		alter: ({ budget }) => {
			for (const request of budget.requests.slice(2, 3))
				Object.assign(request, { status: 502, host: null });
			Object.assign(budget.totals, { cloudflare: 1, failed: 1 });
		},
	},
	{
		fact: "clock",
		alter: ({ budget }) => {
			budget.requests.reverse();
		},
	},
	{
		fact: "recovery",
		alter: ({ recovery }) => {
			recovery.fault.recoveryMs--;
		},
	},
])("refuses evidence that disagrees with its $fact", ({ fact, alter }) => {
	const evidence = checkoutEvidence();
	alter(evidence);
	expect(() => replayCheckoutEvidence(JSON.stringify(evidence))).toThrow(
		`disagrees with its ${fact}`,
	);
});

it.each([
	{ endpoint: "http://127.0.0.1:8080/checkout" },
	{ accountId: "000000000000" },
	{ execution: "live" },
	{ billedMicros: 0 },
])("refuses evidence carrying %o", (extra) => {
	expect(() =>
		replayCheckoutEvidence(JSON.stringify({ ...checkoutEvidence(), ...extra })),
	).toThrow("CheckoutEvidence");
});
