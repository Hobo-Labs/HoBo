export type RunnerTier = string;

export type RunnerTierState = Readonly<{
	id: string;
	backend: RunnerTier;
	enabled: boolean;
	runsOn: string;
	freeSlots: number;
}>;

export type RunnerTierSelection = Readonly<{
	backend: RunnerTier;
	runsOn: string;
	memberId: string;
	spilled: boolean;
}>;

function selectionOf(
	member: RunnerTierState,
	spilled: boolean,
): RunnerTierSelection {
	return {
		backend: member.backend,
		runsOn: member.runsOn,
		memberId: member.id,
		spilled,
	};
}

function isOverflowBackend(backend: RunnerTier): boolean {
	return backend !== "hobo";
}

export function selectRunnerTier(input: {
	members: readonly RunnerTierState[];
	overflowOrder: readonly RunnerTier[];
	currentLabels: readonly string[];
}): RunnerTierSelection | undefined {
	const boundLabels = new Set(
		input.currentLabels
			.map((label) => label.trim())
			.filter((label) => label.length > 0),
	);

	const bound = input.members.find(
		(member) =>
			input.overflowOrder.includes(member.backend) &&
			boundLabels.has(member.runsOn),
	);
	if (bound) return selectionOf(bound, true);

	const hobo = input.members.find(
		(member) =>
			member.backend === "hobo" && member.enabled && member.freeSlots > 0,
	);
	if (hobo) return selectionOf(hobo, false);

	const overflowEnabled = input.members.some(
		(member) => isOverflowBackend(member.backend) && member.enabled,
	);
	if (!overflowEnabled) return undefined;

	for (const backend of input.overflowOrder) {
		const member = input.members.find(
			(candidate) =>
				candidate.backend === backend &&
				candidate.enabled &&
				candidate.freeSlots > 0,
		);
		if (member) return selectionOf(member, true);
	}

	return undefined;
}

export type RunnerVerificationSelection =
	| Readonly<{ kind: "runner"; runner: RunnerTierSelection }>
	| Readonly<{ kind: "local-signoff" }>
	| Readonly<{ kind: "wait"; reason: "availability-unknown" | "no-capacity" }>;

/**
 * Use the ordinary fleet order first. Offer local signoff only when all
 * enabled runner tiers were observed unavailable and the operator enabled it.
 * Unknown capacity is not evidence of an outage. This selects an independent
 * verification path; it never moves or completes an already queued job.
 */
export function selectRunnerVerification(input: {
	members: readonly RunnerTierState[];
	overflowOrder: readonly RunnerTier[];
	unknownMembers: readonly string[];
	localSignoffEnabled: boolean;
}): RunnerVerificationSelection {
	const tag = Object.prototype.toString;
	if (
		!Array.isArray(input.members) ||
		!Array.isArray(input.unknownMembers) ||
		(input.localSignoffEnabled !== true &&
			input.localSignoffEnabled !== false) ||
		input.members.some(
			(member) =>
				tag.call(member) !== "[object Object]" ||
				(member.enabled !== true && member.enabled !== false) ||
				tag.call(member.id) !== "[object String]" ||
				member.id.trim().length === 0 ||
				(member.enabled &&
					((member.backend !== "hobo" &&
						!input.overflowOrder.includes(member.backend)) ||
						tag.call(member.runsOn) !== "[object String]" ||
						member.runsOn.trim().length === 0)) ||
				(member.enabled &&
					(!Number.isSafeInteger(member.freeSlots) || member.freeSlots < 0)) ||
				(member.enabled &&
					member.freeSlots > 0 &&
					input.unknownMembers.includes(member.id)),
		)
	)
		return { kind: "wait", reason: "availability-unknown" };
	const ids = new Set(input.members.map((member) => member.id));
	if (
		ids.size !== input.members.length ||
		input.unknownMembers.some((id) => !ids.has(id))
	)
		return { kind: "wait", reason: "availability-unknown" };
	const runner = selectRunnerTier({
		members: input.members,
		overflowOrder: input.overflowOrder,
		currentLabels: [],
	});
	if (runner) return { kind: "runner", runner };
	if (
		input.members.some(
			(member) => member.enabled && input.unknownMembers.includes(member.id),
		)
	)
		return { kind: "wait", reason: "availability-unknown" };
	return input.localSignoffEnabled
		? { kind: "local-signoff" }
		: { kind: "wait", reason: "no-capacity" };
}
