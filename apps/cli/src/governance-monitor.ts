import { appendFileSync } from "node:fs";
import { join, parse } from "node:path";
import type { CampId } from "@hobo/cd-core";
import type { HoboCli } from "@hobo/commands";
import {
	type AuthContext,
	type AuthDecisionEvent,
	createGovernanceProjections,
	createObservationBudget,
	type ObservationProjections,
	startGovernanceObserver,
} from "@hobo/mcp";
import { parseCdGovernanceProposal } from "./_generated/cue/hobo/parse.js";
import { memoizedImporter } from "./cd-declared-rails.js";
import { defaultModuleImporter } from "./cd-delivery-module.js";
import type { CdGovernance, GovernanceState } from "./cd-governance.js";
import { topologyFilesOf } from "./cd-topology.js";
import { defaultHoboHome } from "./hobo-home.js";
import {
	digest,
	localMonitoringAuth,
	type MonitorTarget,
} from "./local-observations.js";

const SCAN_MS = 300000;
const RESUME_MS = 10000;
const MAX_TICKS = 4;
const FRESH_MS = 10000;
const ANSWER_WAIT_MS = 15000;
const STEP_WAIT_MS = 60000;
const CLOSE_WAIT_MS = 5000;
const NO_EVIDENCE = "unavailable";

export const GOVERNANCE_SOURCES = Object.freeze([
	"governance-drift",
	"governance-health",
	"governance-violations",
	"governance-approvals",
] as const);

type Request = Parameters<
	NonNullable<ObservationProjections[keyof ObservationProjections]>
>[0];
type Snapshot = Readonly<{
	version: string;
	state: GovernanceState;
}>;

export interface GovernanceMonitor {
	readonly sources: typeof GOVERNANCE_SOURCES;
	readonly projections: ObservationProjections;
	version(): Promise<string>;
	isCurrent(version: string): boolean;
	scan(signal: AbortSignal): Promise<void>;
	watch(signal: AbortSignal): Promise<void>;
}

export type OpenGovernance = () => Promise<
	Readonly<{ governance: CdGovernance; close(): Promise<void> }>
>;

function messageOf<T>(error: T): string {
	return error instanceof Error ? error.message : String(error);
}

async function versionOf(state: GovernanceState): Promise<string> {
	const signal = new AbortController().signal;
	const { drift, health, compliance, approvals } = state;
	return digest(
		JSON.stringify([
			await drift?.(signal),
			await health?.(signal),
			await compliance?.(signal),
			await approvals?.(signal),
		]),
	);
}

export function createGovernanceMonitor(
	host: Readonly<{
		target: MonitorTarget;
		owner: string;
		operator: AuthContext;
		subjects: readonly string[];
		open: OpenGovernance;
		cli: HoboCli;
		audit: (event: AuthDecisionEvent) => void;
		now: () => number;
		sleep: (ms: number, signal: AbortSignal) => Promise<void>;
		warn: (line: string) => void;
	}>,
): GovernanceMonitor {
	const { target, owner, operator, subjects, now, sleep, warn } = host;
	const camp = target.camp as CampId;
	const journalTarget = { ...target, cwd: parse(target.cwd).root };
	const budget = createObservationBudget();
	let current: Snapshot | undefined;
	let triedMs = Number.NEGATIVE_INFINITY;
	let refreshing: Promise<void> | undefined;
	let failure: string | undefined;

	function report(problem?: string) {
		if (problem === failure) return;
		failure = problem;
		warn(
			problem === undefined
				? "hobo: governance observation is working again"
				: `hobo: governance observation failed: ${problem}`,
		);
	}

	async function answered<T>(
		work: Promise<T>,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<T> {
		const settled = new AbortController();
		const waiting = AbortSignal.any([
			settled.signal,
			...(signal ? [signal] : []),
		]);
		try {
			return await Promise.race([
				work,
				sleep(waitMs, waiting).then(() => {
					throw new Error(
						`The CD host did not answer in ${waitMs / 1000} seconds`,
					);
				}),
			]);
		} finally {
			settled.abort();
		}
	}

	async function withGovernance<T>(
		use: (governance: CdGovernance) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		const opening = host.open();
		const { governance, close } = await answered(
			opening,
			STEP_WAIT_MS,
			signal,
		).catch((error) => {
			opening.then((late) => late.close()).catch(() => {});
			throw error;
		});
		try {
			return await use(governance);
		} finally {
			await answered(close(), CLOSE_WAIT_MS).catch((error) =>
				warn(`hobo: the CD host did not close: ${messageOf(error)}`),
			);
		}
	}

	async function refresh() {
		try {
			const state = await withGovernance((governance) =>
				answered(governance.read(camp), STEP_WAIT_MS),
			);
			current = {
				version: await versionOf(state),
				state,
			};
		} catch (error) {
			current = undefined;
			report(messageOf(error));
		} finally {
			triedMs = now();
		}
	}

	async function version(): Promise<string> {
		if (now() - triedMs >= FRESH_MS) {
			refreshing ??= refresh().finally(() => {
				refreshing = undefined;
			});
			await answered(refreshing, ANSWER_WAIT_MS).catch(() => {
				current = undefined;
				triedMs = now();
			});
		}
		return current?.version ?? NO_EVIDENCE;
	}

	const isCurrent = (value: string) =>
		value === (current?.version ?? NO_EVIDENCE);

	async function project(
		source: (typeof GOVERNANCE_SOURCES)[number],
		request: Request,
	) {
		const snapshot = current;
		if (
			!snapshot ||
			snapshot.version !== request.grantVersion ||
			request.tenant !== operator.tenant ||
			!subjects.includes(request.subject)
		)
			throw new Error("Governance state unavailable");
		const auth = localMonitoringAuth(
			{ ...operator, subject: request.subject, principal: request.principal },
			target,
			{
				sources: [source],
				version: snapshot.version,
				isCurrent: () => isCurrent(snapshot.version),
			},
		);
		const read = createGovernanceProjections(auth, snapshot.state)[source];
		if (!read) throw new Error("Governance state unavailable");
		return read({ ...request, principal: auth.principal });
	}

	const projections: ObservationProjections = Object.fromEntries(
		GOVERNANCE_SOURCES.map((source) => [
			source,
			(request: Request) => project(source, request),
		]),
	);

	async function scan(signal: AbortSignal): Promise<void> {
		await withGovernance(async (governance) => {
			const state = await answered(governance.read(camp), STEP_WAIT_MS, signal);
			const auth = localMonitoringAuth(
				{ ...operator, tenant: governance.tenant },
				journalTarget,
				{
					sources: GOVERNANCE_SOURCES,
					isCurrent: () => !signal.aborted,
				},
			);
			let tick: ((signal: AbortSignal) => Promise<void>) | undefined;
			const stop = startGovernanceObserver({
				auth,
				owner,
				now,
				cli: host.cli,
				observationBudget: budget,
				auditSink: host.audit,
				host: state,
				schedule: (run) => {
					tick = run;
					return () => {};
				},
				proposeOnce: async ({ source, ...finding }) => {
					const recording = governance
						.propose(
							camp,
							parseCdGovernanceProposal({
								v: 1,
								camp,
								source,
								...finding,
								proposedAt: new Date(now()).toISOString(),
							}),
						)
						.then((recorded) => {
							if (recorded)
								warn(
									`hobo: ${owner} has a new governance proposal for ${camp} (${source}): ${finding.impact} Read it with hobo cd camp show ${camp}`,
								);
						});
					await answered(recording, STEP_WAIT_MS, signal);
				},
			});
			try {
				for (let ticks = 1; ; ticks += 1) {
					try {
						await tick?.(signal);
						return;
					} catch (error) {
						if (ticks === MAX_TICKS || signal.aborted) throw error;
						await sleep(RESUME_MS, signal);
					}
				}
			} finally {
				stop();
			}
		}, signal);
	}

	async function watch(signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			try {
				await scan(signal);
				report();
			} catch (error) {
				if (!signal.aborted) report(messageOf(error));
			}
			await sleep(SCAN_MS, signal).catch(() => {});
		}
	}

	return {
		sources: GOVERNANCE_SOURCES,
		projections,
		version,
		isCurrent,
		scan,
		watch,
	};
}

export function governanceOpener(
	cwd: string,
	env: NodeJS.ProcessEnv,
): OpenGovernance {
	const importModule = memoizedImporter(defaultModuleImporter);
	return async () => {
		const { openDefaultCdHost } = await import("./cd-delivery-command.js");
		const opened = await openDefaultCdHost({
			simulate: false,
			cwd,
			env,
			home: defaultHoboHome(env),
			topologyFiles: topologyFilesOf({}, env),
			importModule,
		});
		if (!opened.ok) throw new Error("The CD journal could not be opened");
		const { host, close } = opened.value;
		if (host.governance) return { governance: host.governance, close };
		await close();
		throw new Error("This CD host keeps no governance state");
	};
}

export function governanceAuditFile(
	home: string,
): (event: AuthDecisionEvent) => void {
	return (event) =>
		appendFileSync(
			join(home, "governance-audit.jsonl"),
			`${JSON.stringify(event)}\n`,
			{ mode: 0o600 },
		);
}
