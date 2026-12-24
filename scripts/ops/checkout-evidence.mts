import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { replayCheckoutEvidence } from "#hobo/example-try-site/checkout-evidence";
import {
	type CutoverCommandDeps,
	processDeps,
	runCutoverCommand,
} from "./staging-cutover-demo.mts";
import {
	type CutoverReport,
	minSavingsToSwitchMicros,
	syntheticOffers,
} from "./staging-cutover-run.mts";

const probeIntervalMs = 250;
const probesPerStep = 41;

const stageName = (stage: string | number) =>
	Number.isInteger(stage) ? `ramp-${stage}` : stage;

function publicRun(report: CutoverReport) {
	const startedAt = Date.parse(report.startedAt);
	const atMs = (at: string) => Date.parse(at) - startedAt;
	const { policyDecision, spend } = report.approval;
	const { availability, refusals } = report;
	return {
		startedAt: report.startedAt,
		approval: {
			engine: policyDecision.engineId,
			effect: policyDecision.effect,
			action: policyDecision.audit.action,
			spendAllowanceMicros: spend,
		},
		decisions: report.decisions.map(
			({ at, capMicros, offers, selected, reason, outcome }) => ({
				atMs: atMs(at),
				capMicros,
				offers,
				selected,
				reason,
				outcome,
			}),
		),
		routes: report.journal.routeWrites.map(({ at, planId }) => ({
			atMs: atMs(at),
			cloudflarePercent: Number(/:p(\d+)$/u.exec(planId)?.[1]),
		})),
		health: report.health.map(
			({ observedAt, stage, backendId, ready, stableUrlServed, healthy }) => ({
				atMs: atMs(observedAt),
				stage: stageName(stage),
				host: syntheticOffers[backendId].host,
				ready,
				stableUrlServed,
				healthy,
			}),
		),
		requests: report.samples.map(({ at, stage, status, ms, version }) => ({
			atMs: atMs(at),
			stage: stageName(stage),
			status: status === "error" ? null : status,
			ms,
			host: version && (version === "A" ? "AWS" : "Cloudflare"),
		})),
		refusals: refusals.samples.map(({ at, capMicros, reason }) => ({
			atMs: atMs(at),
			capMicros,
			reason,
		})),
		totals: {
			requests: availability.probes,
			aws: availability.versionA,
			cloudflare: availability.versionB,
			failed: availability.failed,
			refused: refusals.attempts,
			latencyMs: availability.latencyMs,
		},
	};
}

export function publicEvidence(
	budget: CutoverReport,
	recovery: CutoverReport,
	source: Readonly<{ revision: string; nodeVersion: string }>,
) {
	const { fault } = recovery;
	return {
		execution: budget.execution === "local-loopback" ? "local" : null,
		pricing: budget.costs.pricing,
		billedMicros: budget.costs.billedMicros,
		...source,
		checkoutRevision: budget.checkoutRevision,
		probeIntervalMs: budget.sampling.intervalMs,
		minSavingsToSwitchMicros,
		budget: publicRun(budget),
		recovery: {
			fault: fault && {
				atMs: Date.parse(fault.at) - Date.parse(recovery.startedAt),
				kind: fault.kind,
				recoveryMs: fault.recoveryMs,
			},
			run: publicRun(recovery),
		},
	};
}

export async function captureCheckout(
	deps: CutoverCommandDeps,
	flags: readonly string[],
): Promise<CutoverReport> {
	const directory = await mkdtemp(path.join(tmpdir(), "hobo-checkout-"));
	try {
		const exitCode = await runCutoverCommand(
			[...flags, `--evidence-dir=${directory}`],
			deps,
		);
		if (exitCode !== 0)
			throw new Error(`The checkout run exited with ${exitCode}`);
		const name = (await readdir(directory)).find((file) =>
			file.endsWith("-simple.json"),
		);
		if (!name) throw new Error("The checkout run wrote no report");
		return JSON.parse(await readFile(path.join(directory, name), "utf8"));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

function committedRevision() {
	const git = (...args: readonly string[]) =>
		execFileSync("git", args, { encoding: "utf8" }).trim();
	if (git("status", "--porcelain") !== "")
		throw new Error("Commit or remove every local change before a capture");
	return git("rev-parse", "HEAD");
}

if (import.meta.main) {
	const { values } = parseArgs({ options: { out: { type: "string" } } });
	if (!values.out) throw new Error("Name the evidence file with --out");
	const revision = committedRevision();
	const sampling = [
		`--probe-interval-ms=${probeIntervalMs}`,
		`--probes-per-step=${probesPerStep}`,
	];
	const deps = processDeps();
	const budget = await captureCheckout(deps, sampling);
	const recovery = await captureCheckout(deps, [...sampling, "--stop-canary"]);
	const text = `${JSON.stringify(
		publicEvidence(budget, recovery, {
			revision,
			nodeVersion: process.versions.node,
		}),
	)}\n`;
	replayCheckoutEvidence(text);
	await writeFile(values.out, text);
	console.log(`evidence: ${values.out}`);
}
