import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { PromotionState } from "@hobo/cd-core";
import {
	type AuthContext,
	capabilityForTool,
	type MonitoringProfile,
	type ObservationProjection,
	type ObservationProjections,
	restrictMonitoring,
} from "@hobo/mcp";
import {
	checkGovernanceOwner,
	checkGovernedCamp,
} from "./_generated/cue/hobo/parse.js";
import {
	type DeploymentRecord,
	type DeploymentRecords,
	INCIDENT_STATES,
	isLiveDeployment,
	unhandledDeploymentMode,
	type YardDeploymentView,
} from "./deployment-records.js";

type Page = Awaited<ReturnType<ObservationProjection>>;
type Row = Page["rows"][number];
type Request = Parameters<ObservationProjection>[0];

export const LOCAL_OBSERVATION_SOURCES = Object.freeze([
	"monitoring-health",
	"monitoring-releases",
	"monitoring-incidents",
] as const);

export interface LocalObservationHost {
	readonly projectDir: string;
	readonly deploymentId: string;
	readonly now: () => number;
	readonly records: DeploymentRecords;
}

export interface MonitorTarget {
	readonly cwd: string;
	readonly camp: string;
	readonly signals?: string;
	readonly listen?: number;
	readonly govern?: string;
}

export interface MonitorGrant {
	readonly sources: readonly (keyof ObservationProjections)[];
	readonly version?: string;
	readonly isCurrent?: () => boolean;
}

export function digest(...parts: readonly string[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function page(rows: readonly Row[], after: number, limit: number): Page {
	const next = rows.filter((row) => row.seq > after);
	return { rows: next.slice(0, limit), more: next.length > limit };
}

function releaseState(state: PromotionState): Row["state"] {
	switch (state) {
		case PromotionState.PROMOTED:
			return "healthy";
		case PromotionState.SUPERSEDED:
			return "resolved";
		case PromotionState.FAILED:
		case PromotionState.ROLLED_BACK:
		case PromotionState.REJECTED:
			return "failed";
		case PromotionState.APPLYING:
		case PromotionState.ROLLING_OUT:
		case PromotionState.VERIFYING:
			return "running";
		case PromotionState.UNSPECIFIED:
			return "unknown";
		default:
			return "pending";
	}
}

type Unsequenced = Omit<Row, "seq">;

function sequenced(rows: readonly Unsequenced[]): readonly Row[] {
	return rows
		.filter(
			({ observedAtMs }) =>
				Number.isSafeInteger(observedAtMs) && observedAtMs >= 0,
		)
		.sort(
			(a, b) =>
				a.observedAtMs - b.observedAtMs || a.evidence.localeCompare(b.evidence),
		)
		.map((row, index) => ({ ...row, seq: index + 1 }));
}

const YARD_INCIDENTS: readonly YardDeploymentView["status"][] = [
	"rejected",
	"rolled-back",
	"needs-human",
];

function yardState(view: YardDeploymentView): Row["state"] {
	switch (view.status) {
		case "deployed":
		case "rolled-back":
			return "resolved";
		case "rejected":
		case "needs-human":
			return "failed";
		case "rolling-back":
		case "pruning":
			return "running";
		default:
			return "pending";
	}
}

function evidenceOf(record: DeploymentRecord): string {
	switch (record.mode) {
		case "yard":
			return digest("yard", record.deploymentId);
		case "local":
			return digest(
				"lease",
				record.receipt.leaseId,
				String(record.receipt.pid),
			);
		case "promotion":
			return digest("promotion", record.promotion.promotionId);
		default:
			return unhandledDeploymentMode(record);
	}
}

function releaseRow(record: DeploymentRecord): Unsequenced {
	switch (record.mode) {
		case "yard":
			return {
				observedAtMs: Date.parse(record.recordedAt),
				evidence: evidenceOf(record),
				state: isLiveDeployment(record) ? "healthy" : yardState(record.view),
				metric: "deployment",
				...(record.view.bindleHash !== undefined
					? { revisionRef: digest("bindle", record.view.bindleHash) }
					: undefined),
			};
		case "local":
			return {
				observedAtMs: Date.parse(record.receipt.startedAt),
				evidence: evidenceOf(record),
				state: record.condition.state === "running" ? "healthy" : "unhealthy",
				metric: "deployment",
				serviceRef: digest("service", record.receipt.primaryUrl),
			};
		case "promotion":
			return {
				observedAtMs: Date.parse(record.promotion.requestedAt),
				evidence: evidenceOf(record),
				state: releaseState(record.promotion.state),
				metric: "deployment",
				revisionRef: digest("build", record.promotion.buildId),
			};
		default:
			return unhandledDeploymentMode(record);
	}
}

function isIncident(record: DeploymentRecord): boolean {
	switch (record.mode) {
		case "yard":
			return YARD_INCIDENTS.includes(record.view.status);
		case "local":
			return false;
		case "promotion":
			return INCIDENT_STATES.includes(record.promotion.state);
		default:
			return unhandledDeploymentMode(record);
	}
}

export function createLocalObservationProjections(
	host: LocalObservationHost,
): ObservationProjections {
	const { projectDir, deploymentId, now, records } = host;
	if (!isAbsolute(projectDir))
		throw new Error("Local observations need an absolute project directory");
	function bound(
		rows: (records: readonly DeploymentRecord[]) => readonly Row[],
		scope?: "local",
	) {
		return async (request: Request): Promise<Page> => {
			if (request.cwd !== projectDir)
				throw new Error("Observation outside the monitored project");
			request.signal.throwIfAborted();
			const set = await records.read(
				projectDir,
				deploymentId,
				request.signal,
				scope,
			);
			request.signal.throwIfAborted();
			const [gap] = set.unreadable;
			if (gap) throw new Error(gap.reason);
			return page(rows(set.records), request.after, request.limit);
		};
	}
	return Object.freeze({
		"monitoring-health": bound(
			(found) =>
				found
					.filter((record) => record.mode === "local")
					.map((record, index) => ({
						seq: index + 1,
						observedAtMs: now(),
						evidence: evidenceOf(record),
						state:
							record.condition.state === "running" ? "healthy" : "unhealthy",
						metric: "health",
						serviceRef: digest("service", record.receipt.primaryUrl),
					})),
			"local",
		),
		"monitoring-releases": bound((found) => sequenced(found.map(releaseRow))),
		"monitoring-incidents": bound((found) =>
			sequenced(
				found
					.filter(isIncident)
					.map((record) => ({ ...releaseRow(record), severity: "error" })),
			),
		),
	});
}

export function monitoringProfile({
	govern,
}: MonitorTarget): MonitoringProfile {
	return govern === undefined ? "sre" : "governance-observer";
}

export function localMonitoringAuth(
	operator: AuthContext,
	target: MonitorTarget,
	{ sources, version, isCurrent = () => true }: MonitorGrant = {
		sources: LOCAL_OBSERVATION_SOURCES,
	},
): AuthContext {
	return restrictMonitoring(
		{
			...operator,
			scope: [
				...operator.scope,
				...sources.map((source) => {
					const { port, resource, verb } = capabilityForTool(source);
					return { port, resource, verbs: [verb] };
				}),
			],
		},
		{
			profile: monitoringProfile(target),
			cwd: target.cwd,
			camp: target.camp,
			...(version === undefined ? undefined : { version }),
			isCurrent,
		},
	);
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
	const at = argv.indexOf(flag);
	return at < 0 ? undefined : (argv[at + 1] ?? "");
}

export function monitorTargetOf(
	argv: readonly string[],
): MonitorTarget | undefined {
	const cwd = flagValue(argv, "--monitor");
	const signals = flagValue(argv, "--signals");
	const listen = flagValue(argv, "--listen");
	const govern = flagValue(argv, "--govern");
	if (cwd === undefined) {
		if (signals !== undefined || listen !== undefined || govern !== undefined)
			throw new Error("--signals, --listen and --govern need --monitor");
		return undefined;
	}
	const camp = flagValue(argv, "--camp") ?? "local";
	if (!isAbsolute(cwd))
		throw new Error("--monitor needs the project's absolute directory");
	if (
		govern === undefined
			? !/^[a-z0-9][a-z0-9-]{0,62}$/.test(camp)
			: !checkGovernedCamp(camp).ok
	)
		throw new Error("--camp needs a Camp name");
	if (govern !== undefined) {
		if (!checkGovernanceOwner(govern).ok)
			throw new Error("--govern needs the accountable owner's name");
		if (!argv.includes("--camp"))
			throw new Error("--govern needs the --camp it observes");
		if (signals !== undefined)
			throw new Error(
				"--govern and --signals are separate monitoring profiles; run one server for each",
			);
	}
	if (signals !== undefined && !isAbsolute(signals))
		throw new Error("--signals needs the registration file's absolute path");
	if (
		listen !== undefined &&
		(!/^[0-9]{1,5}$/.test(listen) || Number(listen) > 65535)
	)
		throw new Error("--listen needs a port from 0 to 65535");
	return Object.freeze({
		cwd,
		camp,
		...(signals === undefined ? undefined : { signals }),
		...(listen === undefined ? undefined : { listen: Number(listen) }),
		...(govern === undefined ? undefined : { govern }),
	});
}
