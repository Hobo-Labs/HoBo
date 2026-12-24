import { createHash } from "node:crypto";
import {
	checkApplicationSupportReport,
	parseApplicationSupportReport,
} from "../_generated/cue/management/parse.js";
import type {
	ApplicationAlert,
	ApplicationSupportReport,
} from "../_generated/cue/management/types.js";
import {
	type ApplicationObservation,
	type ApplicationStatus,
	applicationStatus,
} from "./application.js";
import { applicationAlerts, applicationHistory } from "./application-alerts.js";

const retentionMs = 86_400_000;
const heldLimit = 1024;

export type SupportSession = Readonly<{
	scope: ApplicationStatus["scope"];
	authorize: () => Promise<boolean>;
}>;

function key({
	tenant,
	project,
	environment,
	resource,
}: SupportSession["scope"]) {
	return JSON.stringify([tenant, project, environment, resource]);
}

function summarize(
	status: ApplicationStatus,
	alerts: readonly ApplicationAlert[],
	now: number,
) {
	const report = {
		createdAtMs: now,
		deleteAfterMs: now + retentionMs,
		observedAtMs: status.observedAtMs,
		lastHealthyAtMs: status.lastHealthyAtMs,
		backupVerifiedAtMs: status.backupVerifiedAtMs,
		backupCompletedAtMs: status.backupCompletedAtMs,
		state: status.state,
		install: status.install,
		reachability: status.reachability,
		tls: status.tls,
		update: status.update,
		backup: status.backup,
		faults: status.faults.map(({ reason, correlationId }) => ({
			reason,
			correlationId,
		})),
		alerts: alerts.map(
			({ alertId, condition, openedAtMs, lastSeenAtMs, failures }) => ({
				alertId,
				condition,
				openedAtMs,
				lastSeenAtMs,
				failures,
			}),
		),
	};
	const reportId = createHash("sha256")
		.update(JSON.stringify([key(status.scope), status.revision, report]))
		.digest("hex")
		.slice(0, 24);
	const known = Object.fromEntries(
		Object.entries({ ...report, reportId }).filter(
			([, value]) => value !== undefined,
		),
	);
	const versioned = checkApplicationSupportReport({
		...known,
		revision: status.revision,
	});
	return versioned.ok ? versioned.value : parseApplicationSupportReport(known);
}

export class SupportReports {
	private readonly held = new Map<
		string,
		{ report: ApplicationSupportReport; expiry: NodeJS.Timeout }
	>();

	constructor(private readonly now: () => number = Date.now) {}

	async preview(
		session: SupportSession,
		observations: Iterable<ApplicationObservation>,
	) {
		const id = await this.admit(session);
		if (id === undefined) return;
		const now = this.now();
		const observed = [...observations];
		if (observed.some(({ observedAtMs }) => observedAtMs > now))
			throw new Error("An observation is later than the report clock");
		const history = applicationHistory(observed, now);
		const latest = history.at(-1);
		if (!latest || id !== key(latest.scope)) return;
		if (!this.held.has(id) && this.held.size >= heldLimit)
			throw new Error("Too many support reports are held. Try again later");
		const report = summarize(
			applicationStatus(latest, now),
			applicationAlerts(history, now),
			now,
		);
		this.erase(id);
		const expiry = setTimeout(() => this.erase(id), retentionMs);
		expiry.unref();
		this.held.set(id, { report, expiry });
		return structuredClone(report);
	}

	async read(session: SupportSession, reportId: string) {
		const id = await this.admit(session);
		if (id === undefined) return;
		const report = this.held.get(id)?.report;
		return report?.reportId === reportId ? structuredClone(report) : undefined;
	}

	async cancel(session: SupportSession, reportId: string) {
		const id = await this.admit(session);
		if (id === undefined || this.held.get(id)?.report.reportId !== reportId)
			return false;
		this.erase(id);
		return true;
	}

	private async admit({ scope, authorize }: SupportSession) {
		const id = key(scope);
		if ((await authorize().catch(() => false)) !== true) return;
		const held = this.held.get(id);
		if (held && this.now() >= held.report.deleteAfterMs) this.erase(id);
		return id;
	}

	private erase(id: string) {
		clearTimeout(this.held.get(id)?.expiry);
		this.held.delete(id);
	}
}

export type { ApplicationSupportReport };
