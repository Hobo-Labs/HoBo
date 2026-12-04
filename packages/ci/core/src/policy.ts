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
	canonicalBudgetPolicyJson,
	parseBudgetPolicy,
	parseBudgetPolicyDocumentJson,
} from "@hobo/core";
import { scopedBudgetSignalUpdate } from "@hobo/economics-broker";

export { scopedBudgetSignalUpdate } from "@hobo/economics-broker";

import type { Account, BudgetSignal, Lease } from "./_generated/ci_pb.js";
import {
	type CiPolicyProvider,
	type DesiredCiPolicy,
	DesiredCiPolicySchema,
} from "./_generated/policy_pb.js";
import { isGithubLatestLabel } from "./runner-routing/tiers.js";

declare const parsedCiPolicy: unique symbol;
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
	"agent37",
]);

const kubernetesName = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const vercelLocations = new Set(["vercel", "local", "remote"]);
const agent37Template = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}@[1-9][0-9]{0,19}$/u;
const agent37Hostname =
	/^(?=.{1,253}$)(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|\*\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z]{2,63})$/u;
const agent37Sizes = new Set(["2:4", "4:8", "4:16", "4:32", "8:64"]);
const agent37RegistryWildcard = /^\*\.[^.]+\.[a-z]{2}\.[a-z]{2}$/u;

function agent37PoolAllowed(provider: CiPolicyProvider): boolean {
	if (provider.capacity.case !== "pool") return false;
	const pool = provider.capacity.value;
	const size = pool.size;
	const network = pool.network;
	const budget = pool.budget;
	if (!size || !network || !budget) return false;
	return (
		Number.isInteger(pool.minBoxes) &&
		Number.isInteger(pool.maxBoxes) &&
		pool.minBoxes >= 0 &&
		pool.maxBoxes >= pool.minBoxes &&
		pool.maxBoxes > 0 &&
		pool.maxBoxes <= 1000 &&
		["default", "vm", "performance"].includes(pool.type) &&
		agent37Sizes.has(`${size.cpu}:${size.memory}`) &&
		(pool.type !== "default" || (pool.region === "us" && size.cpu !== 8)) &&
		(pool.allowAboveFreeTier || pool.maxBoxes * size.memory <= 32) &&
		Number.isInteger(size.disk) &&
		size.disk >= 1 &&
		size.disk <= 1024 &&
		["us", "eu", "ap-south"].includes(pool.region) &&
		pool.template.length <= 255 &&
		agent37Template.test(pool.template) &&
		Number.isInteger(pool.idleTtlSeconds) &&
		pool.idleTtlSeconds >= 60 &&
		pool.idleTtlSeconds <= 3600 &&
		Number.isInteger(pool.jobTimeoutSeconds) &&
		pool.jobTimeoutSeconds >= 1 &&
		pool.jobTimeoutSeconds <= 19800 &&
		pool.labels.length >= 1 &&
		pool.labels.length <= 16 &&
		new Set(pool.labels).size === pool.labels.length &&
		pool.labels.every(
			(label) => labelPattern.test(label) && label.toLowerCase() !== "hobo",
		) &&
		network.allow.length >= 1 &&
		network.allow.length <= 100 &&
		new Set(network.allow).size === network.allow.length &&
		network.allow.every(
			(entry) =>
				agent37Hostname.test(entry) && !agent37RegistryWildcard.test(entry),
		) &&
		Number.isSafeInteger(budget.limitMicros) &&
		budget.limitMicros >= 0 &&
		budget.period === "month" &&
		Number.isInteger(budget.maxCreatesPerHour) &&
		budget.maxCreatesPerHour >= 1 &&
		budget.maxCreatesPerHour <= 10000
	);
}

function providerKindFieldsAllowed(provider: CiPolicyProvider): boolean {
	const { capacity } = provider;
	if (capacity.case === "pool")
		return (
			provider.kind === "agent37" &&
			provider.location === undefined &&
			agent37PoolAllowed(provider)
		);
	if (provider.kind === "agent37") return false;
	const locationAllowed =
		provider.kind === "vercel"
			? vercelLocations.has(provider.location ?? "")
			: provider.location === undefined;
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
				Number.isInteger(minRunners) &&
				Number.isInteger(maxRunners) &&
				maxRunners >= 1 &&
				maxRunners <= 1000 &&
				minRunners <= maxRunners
			);
		}
		default:
			return locationAllowed && capacity.case === undefined;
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
	return Object.freeze(policy) as ParsedCiPolicy;
}

export function defineCiPolicy(
	input: NonNullable<
		Parameters<typeof create<typeof DesiredCiPolicySchema>>[1]
	>,
): ParsedCiPolicy {
	return parseCiPolicy(JSON.stringify(input));
}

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
