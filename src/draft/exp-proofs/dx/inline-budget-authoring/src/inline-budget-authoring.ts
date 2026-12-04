import { parseBudgetPolicy } from "@hobo/core";
import { isJsonString, isJsonObject } from "./json.js";
export const INLINE_BUDGET_SCHEMA = "hobo.inline-budget/v1";

function roundUsd(value) {
  return Number(Number(value).toFixed(2));
}

function requireObject(value, path) {
  if (!value || !isJsonObject(value) || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`);
  }
  return value;
}

function optionalNumber(value, path) {
  if (value === undefined || value === null) {
    return null;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${path} must be a non-negative number`);
  }
  return value;
}

function requireString(value, path) {
  if (!isJsonString(value) || value.length === 0) {
    throw new TypeError(`${path} must be a non-empty string`);
  }
  return value;
}

function parseTier(input, path, budgetUsd) {
  const tier = requireObject(input, path);
  const upToBudgetFrac = optionalNumber(tier.upToBudgetFrac, `${path}.upToBudgetFrac`);
  const thresholdUsd =
    optionalNumber(tier.thresholdUsd, `${path}.thresholdUsd`) ??
    (upToBudgetFrac === null ? null : budgetUsd * upToBudgetFrac);
  if (thresholdUsd === null) {
    throw new TypeError(`${path} must define thresholdUsd or upToBudgetFrac`);
  }
  return {
    name: requireString(tier.name, `${path}.name`),
    thresholdUsd,
    upToBudgetFrac,
    slo: optionalNumber(tier.slo, `${path}.slo`),
    shed: Array.isArray(tier.shed) ? tier.shed.map((entry, index) => requireString(entry, `${path}.shed[${index}]`)) : [],
  };
}

function parseCostAvailabilityProfile(input, path, fallbackBudgetUsd) {
  if (input === undefined || input === null) {
    return null;
  }
  const profile = requireObject(input, path);
  const budgetUsd = optionalNumber(profile.budgetUsd, `${path}.budgetUsd`) ?? fallbackBudgetUsd;
  if (budgetUsd === null) {
    throw new TypeError(`${path}.budgetUsd is required when the policy has no scoped budget`);
  }
  if (!Array.isArray(profile.tiers) || profile.tiers.length === 0) {
    throw new TypeError(`${path}.tiers must be a non-empty array`);
  }
  return {
    budgetUsd,
    availabilitySlo: optionalNumber(profile.availabilitySlo, `${path}.availabilitySlo`),
    strategy: profile.strategy === undefined ? "shed-low-priority-first" : requireString(profile.strategy, `${path}.strategy`),
    tiers: profile.tiers.map((tier, index) => parseTier(tier, `${path}.tiers[${index}]`, budgetUsd)),
  };
}

export function normalizeCampPolicy(input) {
  const policy = requireObject(input, "policy");
  if (Object.hasOwn(policy, "budget")) throw new TypeError("declare the scoped budget at policy.budgetPolicy");
  const budgetPolicy = policy.budgetPolicy === undefined ? null : parseBudgetPolicy(policy.budgetPolicy);
  const costAvailabilityProfile = parseCostAvailabilityProfile(
    policy.costAvailabilityProfile,
    "policy.costAvailabilityProfile",
    budgetPolicy === null ? null : budgetPolicy.limitMicros / 1_000_000,
  );
  return {
    schema: INLINE_BUDGET_SCHEMA,
    budgetPolicy,
    costAvailabilityProfile,
  };
}

function hoursBetween(startIso, endIso) {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new RangeError("metering.evaluationAt must precede metering.periodEnd");
  }
  return (end - start) / 3_600_000;
}

function resolveActiveTier(profile, projectedPeriodSpendUsd) {
  return profile.tiers.reduce((selected, tier) => {
    if (projectedPeriodSpendUsd <= tier.thresholdUsd) {
      return selected;
    }
    if (!selected || tier.thresholdUsd >= selected.thresholdUsd) {
      return tier;
    }
    return selected;
  }, null);
}

export function surfacePlanBudget({ campName, period = "monthly", projectedMonthlyUsd, policy, metering = null }) {
  const normalized = normalizeCampPolicy(policy);
  if (!Number.isFinite(projectedMonthlyUsd) || projectedMonthlyUsd < 0) throw new RangeError("projectedMonthlyUsd must be a nonnegative number");
  const projected = projectedMonthlyUsd;
  const profile = normalized.costAvailabilityProfile;
  const scopedUsd = normalized.budgetPolicy === null ? null : normalized.budgetPolicy.limitMicros / 1_000_000;
  const hardLimitUsd = scopedUsd === null ? profile?.budgetUsd ?? null : Math.min(scopedUsd, profile?.budgetUsd ?? scopedUsd);
  const advisoryTier = profile?.tiers[0]?.thresholdUsd;
  const softLimitUsd = advisoryTier !== undefined && hardLimitUsd !== null && advisoryTier < hardLimitUsd ? advisoryTier : null;
  const headroomUsd = hardLimitUsd === null ? null : roundUsd(Math.max(0, hardLimitUsd - projected));
  const warnings = [];
  const gateAnnotations = [];

  if (softLimitUsd !== null && projected > softLimitUsd) {
    warnings.push({
      code: "budget-soft-threshold",
      message: `projected ${projected}/mo exceeds soft budget ${softLimitUsd}`,
    });
  }
  if (hardLimitUsd !== null && projected > hardLimitUsd) {
    gateAnnotations.push({
      code: "budget-hard-would-deny",
      message: `projected ${projected}/mo would exceed hard budget ${hardLimitUsd}`,
      effect: "deny",
    });
  }

  let tierPreview = null;
  if (normalized.costAvailabilityProfile && metering) {
    const hoursRemaining = hoursBetween(metering.evaluationAt, metering.periodEnd);
    const projectedPeriodSpendUsd =
      metering.currentSpendUsd + projected + metering.spendVelocityUsdPerHour * hoursRemaining;
    const activeTier = resolveActiveTier(normalized.costAvailabilityProfile, projectedPeriodSpendUsd);
    if (activeTier) {
      tierPreview = {
        tier: activeTier.name,
        thresholdUsd: activeTier.thresholdUsd,
        projectedPeriodSpendUsd,
        shed: activeTier.shed,
        velocityOk: false,
      };
      warnings.push({
        code: "cost-availability-tier-preview",
        message: `spend velocity would enter ${activeTier.name} tier before period end`,
      });
    } else {
      const nominalTier = normalized.costAvailabilityProfile.tiers[0];
      tierPreview = {
        tier: nominalTier.name,
        thresholdUsd: nominalTier.thresholdUsd,
        projectedPeriodSpendUsd,
        shed: [],
        velocityOk: true,
      };
    }
  }

  const humanLines = [
    `Cost & budget (camp ${campName}, ${period})`,
    `  projected:  $${projected.toFixed(2)}/mo`,
  ];
  if (hardLimitUsd !== null || softLimitUsd !== null) {
    const budgetParts = [];
    if (hardLimitUsd !== null) {
      budgetParts.push(`$${hardLimitUsd.toLocaleString("en-US")} hard`);
    }
    if (softLimitUsd !== null) {
      budgetParts.push(`$${softLimitUsd.toLocaleString("en-US")} soft`);
    }
    const headroomText = headroomUsd === null ? "n/a" : `$${headroomUsd.toFixed(2)}`;
    humanLines.push(`  budget:     ${budgetParts.join(" / ")}  →  headroom ${headroomText}`);
  }
  if (tierPreview) {
    const velocityText = tierPreview.velocityOk ? "velocity OK for period" : `would enter ${tierPreview.tier} tier`;
    humanLines.push(
      `  profile:    ${tierPreview.tier} tier (${tierPreview.thresholdUsd} cap)      →  ${velocityText}`,
    );
  }

  return {
    schema: INLINE_BUDGET_SCHEMA,
    camp: campName,
    period,
    projectedMonthlyUsd: projected,
    budget: {
      softLimitUsd,
      hardLimitUsd,
      headroomUsd,
      tierPreview,
      gateAnnotations,
    },
    warnings,
    humanBlock: `${humanLines.join("\n")}\n`,
  };
}
