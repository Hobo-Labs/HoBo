import { CD_DEFAULTS } from "../events.js";

export const LEGAL_HOLD_LABEL = "hobo.cd/legal-hold" as const;

export type RetentionKeepReason =
	| "deployed"
	| "rollback-depth"
	| "legal-hold"
	| "in-flight-promotion"
	| "bypass"
	| "young";

export type RetentionCandidate = Readonly<{
	buildId: string;
	bindle: string;
	recordedAtMs: number;
	labels: Readonly<Record<string, string>>;
}>;

export type CampDeployments = Readonly<{
	campId: string;
	buildIds: readonly string[];
}>;

export type RetentionPin = Readonly<{
	buildId: string;
	reason: "in-flight-promotion" | "bypass";
}>;

export type RetentionPolicy = Readonly<{
	bindle: string;
	keepPerCamp: number;
	keepUnpromotedMs: number;
	legalHoldLabels: readonly string[];
}>;

export type RetentionInput = Readonly<{
	policy: RetentionPolicy;
	nowMs: number;
	candidates: readonly RetentionCandidate[];
	deployments: readonly CampDeployments[];
	pinned: readonly RetentionPin[];
}>;

export type RetentionPlan = Readonly<{
	retire: readonly string[];
	kept: readonly Readonly<{ buildId: string; reason: RetentionKeepReason }>[];
}>;

function underHold(
	labels: Readonly<Record<string, string>>,
	holds: readonly string[],
): boolean {
	if (Object.hasOwn(labels, LEGAL_HOLD_LABEL)) return true;
	return holds.some((hold) => {
		const at = hold.indexOf("=");
		if (at < 0) return Object.hasOwn(labels, hold);
		return labels[hold.slice(0, at)] === hold.slice(at + 1);
	});
}

export function planRetention(input: RetentionInput): RetentionPlan {
	const keepPerCamp =
		input.policy.keepPerCamp > 0
			? input.policy.keepPerCamp
			: CD_DEFAULTS.retentionKeepPerCamp;
	const keepMs =
		input.policy.keepUnpromotedMs > 0
			? input.policy.keepUnpromotedMs
			: CD_DEFAULTS.retentionKeepUnpromotedMs;
	const reasons = new Map<string, RetentionKeepReason>();
	const mark = (buildId: string, why: RetentionKeepReason) => {
		if (!reasons.has(buildId)) reasons.set(buildId, why);
	};
	for (const camp of input.deployments) {
		const history = camp.buildIds;
		const current = history.at(-1);
		if (current) mark(current, "deployed");
	}
	for (const camp of input.deployments) {
		for (const buildId of camp.buildIds.slice(-(keepPerCamp + 1), -1))
			mark(buildId, "rollback-depth");
	}
	const pins = [...input.pinned].sort((a, b) =>
		a.reason < b.reason ? 1 : a.reason > b.reason ? -1 : 0,
	);
	for (const pin of pins) mark(pin.buildId, pin.reason);

	const retire: string[] = [];
	const kept: { buildId: string; reason: RetentionKeepReason }[] = [];
	const ordered = [...input.candidates]
		.filter(
			(candidate) =>
				input.policy.bindle === "" || candidate.bindle === input.policy.bindle,
		)
		.sort((a, b) =>
			a.buildId < b.buildId ? -1 : a.buildId > b.buildId ? 1 : 0,
		);
	for (const candidate of ordered) {
		if (underHold(candidate.labels, input.policy.legalHoldLabels))
			mark(candidate.buildId, "legal-hold");
		if (input.nowMs - candidate.recordedAtMs < keepMs)
			mark(candidate.buildId, "young");
		const why = reasons.get(candidate.buildId);
		if (why) kept.push({ buildId: candidate.buildId, reason: why });
		else retire.push(candidate.buildId);
	}
	return Object.freeze({
		retire: Object.freeze(retire),
		kept: Object.freeze(kept),
	});
}
