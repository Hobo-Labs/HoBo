import {
	type create,
	fromJson,
	type JsonObject,
	type JsonValue,
	toJson,
} from "@bufbuild/protobuf";
import {
	type BudgetPolicy,
	type BudgetScopeIdentity,
	budgetScopeIdentityKey,
	budgetThresholdSignalKey,
	budgetThresholdUsd,
	canonicalBudgetPolicyJson,
	parseBudgetPolicy,
	parseBudgetPolicyDocumentJson,
} from "@hobo/core";
import type { Account, BudgetSignal, Lease } from "./_generated/ci_pb.js";
import {
	type CiPolicyProvider,
	type DesiredCiPolicy,
	DesiredCiPolicySchema,
} from "./_generated/policy_pb.js";
import { isGithubLatestLabel } from "./fleet-overflow.js";

declare const parsedCiPolicy: unique symbol;
/** Generated authored intent, parsed and frozen before publishing. */
export type ParsedCiPolicy = DesiredCiPolicy & {
	readonly budget: NonNullable<DesiredCiPolicy["budget"]>;
	readonly routing: NonNullable<DesiredCiPolicy["routing"]>;
	readonly [parsedCiPolicy]: true;
};

const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const connectionPattern = /^[A-Za-z0-9_.:/-]{1,200}$/;
const labelPattern = /^[A-Za-z0-9_.-]{1,100}$/;
const providers = new Set([
	"github",
	"blacksmith",
	"depot",
	"warpbuild",
	"kubernetes",
	"hobo-box-worker",
	"local",
	"vercel",
	"azure-devops",
	"dagger",
	"cloudflare",
]);

const kubernetesName = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const vercelLocations = new Set(["vercel", "local", "remote"]);

/**
 * Kind-specific fields are closed: only kubernetes carries a scale set or an
 * engine, and every vercel provider declares its execution location.
 */
function providerKindFieldsAllowed(provider: CiPolicyProvider): boolean {
	const locationAllowed =
		provider.kind === "vercel"
			? vercelLocations.has(provider.location ?? "")
			: provider.location === undefined;
	const { capacity } = provider;
	switch (capacity.case) {
		case "engine":
			return (
				locationAllowed &&
				provider.kind === "kubernetes" &&
				kubernetesName.test(capacity.value.name)
			);
		case "scaleSet": {
			const { name, namespace, minRunners, maxRunners } = capacity.value;
			return (
				locationAllowed &&
				provider.kind === "kubernetes" &&
				kubernetesName.test(name) &&
				kubernetesName.test(namespace) &&
				maxRunners >= 1 &&
				maxRunners <= 1000 &&
				minRunners <= maxRunners
			);
		}
		default:
			return locationAllowed;
	}
}

export function ciBudgetPolicy(value: {
	budgetPolicy?: JsonObject | undefined;
}): BudgetPolicy | undefined {
	return value.budgetPolicy ? parseBudgetPolicy(value.budgetPolicy) : undefined;
}

/** Shared charges follow their financial period across logical CI accounts. */
export function ciBudgetLeaseScope(
	accountId: string,
	common: BudgetPolicy | undefined,
) {
	return (lease: Lease) =>
		common && lease.budgetId
			? lease.budgetTenantId === common.tenantId &&
				lease.budgetId === common.budgetId &&
				lease.budgetPeriodId === common.periodId
			: lease.accountId === accountId;
}

/** Exact canonical content identity; it is never a caller-supplied digest. */
export function ciBudgetPolicyJson(value?: JsonObject): string {
	return value ? canonicalBudgetPolicyJson(parseBudgetPolicy(value)) : "";
}

export function ciRoutingObjective(
	strategy: string,
): "min-cost" | "maximize-credits" {
	if (!strategy || strategy === "min-cost") return "min-cost";
	if (strategy === "maximize-credits") return "maximize-credits";
	throw new Error("unsupported CI routing strategy");
}

export function ciBudgetIdentity(
	account: { budgetPolicy?: JsonObject | undefined },
	at: string,
) {
	const common = ciBudgetPolicy(account);
	if (!common)
		return {
			budgetTenantId: "",
			budgetId: "",
			budgetPeriodId: "",
			budgetPolicyRevision: "",
			budgetPolicyDigest: "",
		};
	const now = Date.parse(at);
	if (
		!Number.isFinite(now) ||
		(common.periodKind === "fixed-window" &&
			!(
				now >= Number(common.periodStartsAtMs) &&
				now < Number(common.periodEndsAtMs)
			))
	)
		throw new Error("CI budget period is not active");
	return {
		budgetTenantId: common.tenantId,
		budgetId: common.budgetId,
		budgetPeriodId: common.periodId,
		budgetPolicyRevision: String(common.revision),
		budgetPolicyDigest: canonicalBudgetPolicyJson(common),
	};
}

export function ciQueueBudgetMs(account: {
	budgetPolicy?: JsonObject | undefined;
}): number | undefined {
	const common = ciBudgetPolicy(account);
	const applicable =
		common?.constraints
			.filter(
				(constraint) =>
					constraint.key === "ci.queue.duration" &&
					(constraint.workload === "*" || constraint.workload === "ci") &&
					constraint.unit === "ms" &&
					!constraint.target,
			)
			.map((constraint) => constraint.maximum) ?? [];
	return applicable.length ? Math.min(...applicable) : undefined;
}

type CiSignalPolicy = {
	tenantId: string;
	budgetPolicy?: JsonObject | undefined;
};

function signalScope(policy: CiSignalPolicy) {
	const common = ciBudgetPolicy(policy);
	if (!common || common.tenantId !== policy.tenantId)
		throw new Error("CI signal requires a matching budget policy");
	return {
		identity: {
			tenantId: common.tenantId,
			budgetId: common.budgetId,
			periodId: common.periodId,
			policyRevision: String(common.revision),
		},
		budgetUsd: common.limitMicros / 1_000_000,
	};
}

function signalWatermarkKey(identity: BudgetScopeIdentity, fraction: number) {
	return `broker:v2:${budgetScopeIdentityKey(identity)}:${fraction}`;
}

export function ciBudgetSignalKey(
	policy: CiSignalPolicy,
	fraction: number,
): string {
	return signalWatermarkKey(signalScope(policy).identity, fraction);
}

export function ciBudgetSignalUpdate(
	signal: BudgetSignal,
	expected: CiSignalPolicy,
) {
	const { identity, budgetUsd } = signalScope(expected);
	if (signal.data?.budgetUsd !== budgetUsd)
		throw new Error("budget signal does not match the policy limit");
	return scopedBudgetSignalUpdate(signal, identity);
}

/** Validate the Broker wire fact at the active scope. Cycle zero initializes
 * a threshold and is stored as watermark one. */
export function scopedBudgetSignalUpdate(
	signal: BudgetSignal,
	identity: BudgetScopeIdentity,
) {
	const data = signal.data;
	if (
		!data?.identity ||
		data.tenantId !== identity.tenantId ||
		budgetScopeIdentityKey(data.identity) !== budgetScopeIdentityKey(identity)
	)
		throw new Error("invalid or foreign CI budget signal identity");
	const transition =
		signal.type === "budget.StateReset"
			? "reset"
			: signal.type === "budget.ThresholdCrossed"
				? "crossed"
				: signal.type === "budget.Recovered"
					? "recovered"
					: undefined;
	if (!transition) throw new Error("unsupported CI budget signal transition");
	// The shared key constructor validates the threshold range and the cycle
	// for this transition. Reserve the last uint32 for the persisted watermark.
	if (
		data.cycle === 0xffff_ffff ||
		data.signalKey !==
			budgetThresholdSignalKey(
				identity,
				data.thresholdFraction,
				transition,
				data.cycle,
			) ||
		!/^[a-f0-9]{64}$/.test(data.policyDigest)
	)
		throw new Error("budget signal identity, revision or reset mismatch");
	if (
		!Number.isFinite(data.netSpentUsd) ||
		data.thresholdUsd !==
			budgetThresholdUsd(data.budgetUsd, data.thresholdFraction)
	)
		throw new Error("invalid CI budget signal amounts");
	// Each edge flips the reset state. A contradictory higher cycle could
	// otherwise consume the watermark reserved for the real crossing.
	const initiallyCrossed = data.budgetUsd === 0;
	const crossed = data.cycle % 2 === 0 ? initiallyCrossed : !initiallyCrossed;
	if (
		data.crossed !== crossed ||
		(transition === "reset"
			? data.netSpentUsd !== 0
			: (transition === "crossed") !== crossed ||
				data.netSpentUsd >= data.thresholdUsd !== crossed)
	)
		throw new Error("budget signal state disagrees with threshold");
	return {
		key: signalWatermarkKey(identity, data.thresholdFraction),
		watermark: data.cycle + 1,
		crossed,
	};
}

/** The core parser has established the complete policy structure beforehand. */
function freezeBudgetPolicy(value: JsonObject): void {
	Object.freeze(value.workloads);
	if (Array.isArray(value.constraints))
		for (const constraint of value.constraints) Object.freeze(constraint);
	Object.freeze(value.constraints);
	Object.freeze(value);
}

/** Protobuf JSON also accepts alternate field spellings, numeric strings and
 * null as an omitted value. A policy document must preserve every authored
 * field and value when decoded into its published JSON representation. */
function preservesAuthoredFields(
	input: JsonValue,
	decoded: JsonValue | undefined,
): boolean {
	if (input instanceof Object && decoded instanceof Object) {
		// The wire decoder has checked the container types and array lengths.
		// Walk only supplied keys, including array indices. Implicit defaults
		// may add fields. The comparison reads only the decoded object's own data.
		return Object.entries(input).every(([key, item]) =>
			preservesAuthoredFields(
				item,
				Object.getOwnPropertyDescriptor(decoded, key)?.value,
			),
		);
	}
	return input === decoded;
}

/** Parse a data manifest; provider/Station authority is resolved by the host. */
export function parseCiPolicy(json: string): ParsedCiPolicy {
	const document = parseBudgetPolicyDocumentJson(json);
	const policy = fromJson(DesiredCiPolicySchema, document);
	if (
		!preservesAuthoredFields(
			document,
			toJson(DesiredCiPolicySchema, policy, { alwaysEmitImplicit: true }),
		)
	)
		throw new Error("invalid authored CI policy JSON fields or values");
	if (!idPattern.test(policy.accountId) || !idPattern.test(policy.tenantId))
		throw new Error("invalid CI policy account or tenant");
	if (
		policy.pool?.label !== "hobo" ||
		policy.pool.os !== "linux" ||
		policy.pool.architecture !== "x64"
	)
		throw new Error("unsupported CI runner pool");
	if (
		policy.budget?.scope !== "ci-account" ||
		policy.budget.currency !== "USD" ||
		policy.budget.period !== "manual" ||
		policy.budget.timeZone !== "UTC" ||
		!Number.isSafeInteger(policy.budget.limitMicros) ||
		policy.budget.limitMicros < 0
	)
		throw new Error("invalid or unsupported CI account budget");
	if (
		!policy.routing ||
		!["min-cost", "maximize-credits"].includes(policy.routing.strategy) ||
		policy.routing.noEligibleProvider !== "queue" ||
		policy.routing.unknownAllocation !== "zero"
	)
		throw new Error("unsupported CI routing strategy");
	const common = ciBudgetPolicy(policy);
	if (
		common &&
		(common.tenantId !== policy.tenantId ||
			!common.workloads.includes("ci") ||
			common.objective !== policy.routing.strategy)
	)
		throw new Error(
			"common budget policy tenant, workload or objective disagrees with CI intent",
		);
	if (policy.budgetPolicy) freezeBudgetPolicy(policy.budgetPolicy);
	if (policy.providers.length === 0 || policy.providers.length > 100)
		throw new Error("invalid CI provider count");
	const ids = new Set<string>();
	for (const provider of policy.providers) {
		if (
			!idPattern.test(provider.id) ||
			ids.has(provider.id) ||
			!providers.has(provider.kind) ||
			!connectionPattern.test(provider.connectionRef) ||
			!labelPattern.test(provider.runsOn) ||
			provider.runsOn.toLowerCase() === "hobo" ||
			(provider.kind === "github" && isGithubLatestLabel(provider.runsOn)) ||
			(provider.kind === "local" && provider.runsOn !== "hobo-local-host") ||
			!providerKindFieldsAllowed(provider)
		)
			throw new Error("invalid CI provider declaration");
		ids.add(provider.id);
		Object.freeze(provider.capacity.value);
		Object.freeze(provider.capacity);
		Object.freeze(provider);
	}
	if (policy.thresholds.length && !common)
		throw new Error("CI thresholds require a scoped budget policy");
	if (policy.thresholds.length > 100) throw new Error("too many CI thresholds");
	const thresholds = new Set<number>();
	for (const threshold of policy.thresholds) {
		if (
			!Number.isFinite(threshold.fraction) ||
			threshold.fraction <= 0 ||
			threshold.fraction > 1 ||
			thresholds.has(threshold.fraction) ||
			new Set(threshold.allow).size !== threshold.allow.length ||
			threshold.allow.some((id) => !ids.has(id))
		)
			throw new Error("invalid CI threshold profile");
		thresholds.add(threshold.fraction);
		Object.freeze(threshold.allow);
		Object.freeze(threshold);
	}
	Object.freeze(policy.providers);
	Object.freeze(policy.thresholds);
	Object.freeze(policy.pool);
	Object.freeze(policy.budget);
	Object.freeze(policy.routing);
	// SAFETY: all dependent invariants are established above and the record is frozen.
	return Object.freeze(policy) as ParsedCiPolicy;
}

/** Compile deterministic SDK-authored data without resolving or calling providers. */
export function defineCiPolicy(
	input: NonNullable<
		Parameters<typeof create<typeof DesiredCiPolicySchema>>[1]
	>,
): ParsedCiPolicy {
	return parseCiPolicy(JSON.stringify(input));
}

/** Apply operator intent and active threshold gates without re-enabling runtime-disabled offers. */
export function effectiveCiAccount(
	account: Account,
	policy: ParsedCiPolicy,
): Account {
	if (account.id !== policy.accountId)
		throw new Error("policy belongs to another account");
	const previous = ciBudgetPolicy(account);
	const common = ciBudgetPolicy(policy);
	if (
		previous &&
		(!common ||
			previous.tenantId !== common.tenantId ||
			previous.budgetId !== common.budgetId)
	)
		throw new Error(
			"common CI budget authority cannot be dropped or reassigned",
		);
	const threshold = [...policy.thresholds]
		.sort((left, right) => right.fraction - left.fraction)
		.find(
			(entry) =>
				account.routingSignalCrossed[
					ciBudgetSignalKey(policy, entry.fraction)
				] === true,
		);
	const allowed = threshold ? new Set(threshold.allow) : undefined;
	return {
		...account,
		budgetMicros: Math.min(
			account.budgetMicros,
			policy.budget.limitMicros,
			common?.limitMicros ?? Number.MAX_SAFE_INTEGER,
		),
		routingStrategy: policy.routing.strategy,
		budgetPolicy: policy.budgetPolicy,
		offers: account.offers.map((offer) => {
			const intended = policy.providers.find((entry) => entry.id === offer.id);
			return {
				...offer,
				enabled:
					offer.enabled &&
					!!intended &&
					intended.enabled &&
					intended.kind === offer.provider &&
					intended.connectionRef === offer.providerAccountId &&
					intended.runsOn === offer.runsOn &&
					(!allowed || allowed.has(offer.id)),
			};
		}),
	};
}
