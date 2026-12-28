import { createHash } from "node:crypto";
import type { AuthContext } from "../core/auth.js";
import type {
	ObservationRow,
	ObservationSource,
} from "./_generated/cue/mcp_observations/types.js";
import type { ObservationProjections } from "./observations.js";

type Read<T> = (signal: AbortSignal) => Promise<T>;
type Occurrence = { occurrence: string };
type Pack = { id: string; version: string; rules: readonly { id: string }[] };

export type GovernanceHost<P extends Pack = Pack> = Readonly<{
	observedAtMs: number;
	policy?: Read<P | undefined>;
	evaluate?: (pack: P) => { decision: { effect: string } };
	decisions?: Read<
		readonly { effect: string; decisionId: string; decidedAt: string }[]
	>;
	approvals?: Read<
		readonly { status: string; requestId: string; requestedAtMs: number }[]
	>;
	health?: Read<({ health?: string } & Occurrence) | undefined>;
	drift?: Read<({ resources: readonly unknown[] } & Occurrence) | undefined>;
	compliance?: Read<
		({ state: string; findings: readonly unknown[] } & Occurrence) | undefined
	>;
	measures?: Read<({ overCost: boolean | null } & Occurrence) | undefined>;
}>;

function bounded<T>(rows: readonly T[]) {
	if (rows.length > 250)
		throw new Error("Governance snapshot exceeds read budget");
	return rows;
}

function occurrenceId(value: string) {
	if (!value?.trim()) throw new Error("Governance occurrence unavailable");
	return value;
}

function effectState(effect: string) {
	switch (effect) {
		case "deny":
			return "denied";
		case "require-approval":
			return "pending";
		case "allow":
			return "allowed";
		default:
			return "unknown";
	}
}

export function createGovernanceProjections<P extends Pack>(
	auth: AuthContext,
	host: GovernanceHost<P>,
): ObservationProjections {
	const grant = auth.monitoring;
	if (!grant) throw new Error("Missing monitoring grant");
	const projections: ObservationProjections = {};
	const {
		observedAtMs,
		policy,
		evaluate,
		decisions,
		approvals,
		health,
		drift,
		compliance,
		measures,
	} = host;
	function fact(
		state: ObservationRow["state"],
		ref: string,
		at = observedAtMs,
		amount?: number,
		occurrence?: string,
	) {
		return { state, ref, observedAtMs: at, amount, occurrence };
	}
	function bind(
		source: ObservationSource,
		read: Read<readonly ReturnType<typeof fact>[]>,
	) {
		if (!grant.permits(auth, source)) return;
		let fingerprint: string | undefined;
		projections[source] = async (request) => {
			const { signal, after, limit } = request;
			signal.throwIfAborted();
			if (
				request.tenant !== auth.tenant ||
				request.subject !== auth.subject ||
				request.principal !== auth.principal ||
				request.cwd !== grant.cwd ||
				request.camp !== grant.camp ||
				request.grantVersion !== grant.version ||
				!grant.permits(auth, source)
			)
				throw new Error("Governance snapshot unavailable");
			const records = await read(signal);
			signal.throwIfAborted();
			if (!grant.permits(auth, source) || (after && after >= records.length))
				throw new Error("Governance snapshot expired");
			const digest = createHash("sha256")
				.update(JSON.stringify(records))
				.digest("hex");
			if (fingerprint !== undefined && digest !== fingerprint)
				throw new Error("Governance snapshot changed");
			fingerprint = digest;
			const rows = records
				.slice(after, after + limit)
				.map(({ ref, state, observedAtMs, amount, occurrence }, index) => {
					const seq = after + index + 1;
					const evidence = createHash("sha256")
						.update(
							JSON.stringify([
								source,
								grant.version,
								seq,
								ref,
								state,
								observedAtMs,
								amount,
							]),
						)
						.digest("hex");
					const row: ObservationRow = { seq, state, observedAtMs, evidence };
					if (amount !== undefined) row.amount = amount;
					if (occurrence !== undefined)
						row.findingRef = createHash("sha256")
							.update(
								JSON.stringify([
									auth.tenant,
									grant.cwd,
									grant.camp,
									source,
									occurrence,
								]),
							)
							.digest("hex");
					return row;
				});
			return { rows, more: records.length > after + rows.length };
		};
	}
	if (policy) {
		async function required(signal: AbortSignal) {
			const pack = await policy(signal);
			signal.throwIfAborted();
			if (!pack?.id || !pack.version) throw new Error("Policy unavailable");
			bounded(pack.rules);
			return pack;
		}
		bind("governance-policies", async (signal) => {
			const pack = await required(signal);
			return pack.rules.map((rule) =>
				fact("running", JSON.stringify([pack.id, pack.version, rule.id])),
			);
		});
		if (evaluate)
			bind("governance-evaluate", async (signal) => {
				const pack = await required(signal);
				if (!grant.permits(auth, "governance-evaluate"))
					throw new Error("Governance snapshot expired");
				const { decision } = evaluate(pack);
				return [
					fact(
						effectState(decision.effect),
						JSON.stringify([pack.id, pack.version, decision.effect]),
					),
				];
			});
	}
	if (decisions)
		bind("governance-denials", async (signal) =>
			bounded(await decisions(signal))
				.filter((d) => d.effect === "deny")
				.map((d) => fact("denied", d.decisionId, Date.parse(d.decidedAt))),
		);
	if (approvals)
		bind("governance-approvals", async (signal) =>
			bounded(await approvals(signal))
				.filter((a) => a.status === "pending")
				.map((a) =>
					fact(
						"pending",
						a.requestId,
						a.requestedAtMs,
						undefined,
						occurrenceId(a.requestId),
					),
				),
		);
	if (health)
		bind("governance-health", async (signal) => {
			const record = await health(signal);
			const state = record?.health;
			return [
				fact(
					state === "healthy" || state === "unhealthy" ? state : "unknown",
					"release",
					observedAtMs,
					undefined,
					record && occurrenceId(record.occurrence),
				),
			];
		});
	if (drift)
		bind("governance-drift", async (signal) => {
			const record = await drift(signal);
			return [
				fact(
					!record
						? "unknown"
						: record.resources.length
							? "unhealthy"
							: "healthy",
					"drift",
					observedAtMs,
					record?.resources.length,
					record && occurrenceId(record.occurrence),
				),
			];
		});
	if (compliance)
		bind("governance-violations", async (signal) => {
			const record = await compliance(signal);
			const state = record?.state;
			return [
				fact(
					state === "noncompliant"
						? "unhealthy"
						: state === "compliant"
							? "healthy"
							: "unknown",
					"posture",
					observedAtMs,
					record?.findings.length,
					record && occurrenceId(record.occurrence),
				),
			];
		});
	if (measures)
		bind("governance-budget", async (signal) => {
			const cost = await measures(signal);
			return [
				fact(
					cost?.overCost === true
						? "unhealthy"
						: cost?.overCost === false
							? "healthy"
							: "unknown",
					"measures",
					observedAtMs,
					undefined,
					cost && occurrenceId(cost.occurrence),
				),
			];
		});
	return projections;
}
