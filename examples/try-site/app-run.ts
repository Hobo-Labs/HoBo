import type {
	ParsedTestRun,
	RunStep,
	TestRun,
} from "@hobo/core/execution-evidence";
import { parseTestRun } from "@hobo/core/execution-evidence-schemas";

export type RunSample = {
	readonly memoryMb: number;
	readonly cpuPercent: number;
};
export type RunCheck =
	| (() => Promise<string>)
	| { readonly notApplicable: string }
	| { readonly neverRun: string };
export type AppUnderTest = {
	readonly artifacts: () => Promise<TestRun["artifacts"]>;
	readonly measured?: {
		readonly scope: string;
		readonly sample: () => Promise<RunSample>;
	};
	readonly start: () => Promise<void>;
	readonly probe: () => Promise<string>;
	readonly firstUse: RunCheck;
	readonly backup: RunCheck;
	readonly restore: RunCheck;
	readonly teardown: () => Promise<string>;
};
export type RunIdentity = Pick<
	TestRun,
	"mode" | "revision" | "target" | "version"
> & { readonly url?: string };
export type RunTools = {
	readonly now: () => number;
	readonly pause: (ms: number) => Promise<void>;
	readonly reportFailure: (step: string, error: Error) => void;
};

const SAMPLE_INTERVAL_MS = 500;

const stepNames = {
	start: "start",
	probe: "health check",
	firstUse: "first use",
	backup: "backup",
	restore: "restore",
	teardown: "cleanup",
} as const;

const asError = (cause: unknown) =>
	cause instanceof Error ? cause : new Error("Unknown failure", { cause });

function range(values: readonly number[]) {
	const min = Math.round(Math.min(...values));
	return { min, spread: Math.round(Math.max(...values)) - min };
}

export async function recordAppRun(
	{ url, ...identity }: RunIdentity,
	app: AppUnderTest,
	tools: RunTools,
): Promise<ParsedTestRun> {
	const startedAt = tools.now();
	const samples: RunSample[] = [];
	let stoppedAfter: string | undefined;
	let sampling = app.measured !== undefined;

	async function sampleUntilStopped(): Promise<void> {
		while (sampling && app.measured) {
			try {
				samples.push(await app.measured.sample());
			} catch (error) {
				if (!sampling) return;
				tools.reportFailure("measurement", asError(error));
			}
			if (sampling) await tools.pause(SAMPLE_INTERVAL_MS);
		}
	}

	async function attempt(
		step: keyof typeof stepNames,
		run: () => Promise<string>,
	): Promise<RunStep> {
		const from = tools.now();
		try {
			const result = await run();
			return { verdict: "passed", result, durationMs: tools.now() - from };
		} catch (error) {
			tools.reportFailure(stepNames[step], asError(error));
			stoppedAfter ??= stepNames[step];
			return {
				verdict: "failed",
				reason: `The ${stepNames[step]} did not finish as expected.`,
			};
		}
	}

	async function check(
		step: "probe" | "firstUse" | "backup" | "restore",
		plan: RunCheck,
	): Promise<RunStep> {
		if (stoppedAfter)
			return {
				verdict: "never-run",
				reason: `The run stopped after the ${stoppedAfter}.`,
			};
		if ("notApplicable" in plan)
			return { verdict: "not-applicable", reason: plan.notApplicable };
		if ("neverRun" in plan)
			return { verdict: "never-run", reason: plan.neverRun };
		return attempt(step, plan);
	}

	async function runChecks(started: RunStep) {
		try {
			const probe =
				started.verdict === "passed"
					? await check("probe", app.probe)
					: started;
			const firstUse = await check("firstUse", app.firstUse);
			const backup = await check("backup", app.backup);
			const restore = await check("restore", app.restore);
			return { probe, firstUse, backup, restore };
		} finally {
			sampling = false;
		}
	}

	let steps: Omit<TestRun["steps"], "teardown">;
	let artifacts: TestRun["artifacts"] = [];
	let teardown: RunStep;
	try {
		const started = await attempt("start", async () => {
			await app.start();
			return stepNames.start;
		});
		const [sampler, checks] = await Promise.allSettled([
			sampleUntilStopped(),
			runChecks(started),
		]);
		if (checks.status === "rejected") throw checks.reason;
		if (sampler.status === "rejected") throw sampler.reason;
		steps = checks.value;
		try {
			artifacts = await app.artifacts();
		} catch (error) {
			tools.reportFailure("artifact digests", asError(error));
		}
	} finally {
		teardown = await attempt("teardown", app.teardown);
	}
	return parseTestRun({
		...identity,
		...(url && { url }),
		date: new Date(startedAt).toISOString().slice(0, 10),
		durationMs: tools.now() - startedAt,
		artifacts: [...artifacts].sort(),
		...(app.measured &&
			samples.length > 0 && {
				resources: {
					scope: app.measured.scope,
					samples: samples.length,
					memoryMb: range(samples.map(({ memoryMb }) => memoryMb)),
					cpuPercent: range(samples.map(({ cpuPercent }) => cpuPercent)),
				},
			}),
		steps: { ...steps, teardown },
	});
}

export const formatAppRun = ({
	mode,
	url,
	revision,
	version,
	target,
	date,
	durationMs,
	artifacts,
	resources,
	steps,
}: ParsedTestRun) =>
	`${JSON.stringify(
		{
			mode,
			url,
			revision,
			version,
			target,
			date,
			durationMs,
			artifacts,
			resources,
			steps,
		},
		null,
		"\t",
	)}\n`;
