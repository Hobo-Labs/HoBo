import {
	evaluateUpgradeDryRun,
	parseCompatibilityInputs,
	parseRollbackEvidence,
	type UpgradeDryRunRequest,
} from "./upgrade-preflight.js";
import type { UpgradeRolloutYard } from "./upgrade-rollout-plan.js";
import type { PreflightResult } from "./upgrade-rollout-state.js";

export function installedRelease(request: UpgradeDryRunRequest): string {
	return parseCompatibilityInputs(
		JSON.parse(JSON.stringify(request.compatibility)),
	).currentVersion;
}

export function evaluateYardPreflight(
	request: UpgradeDryRunRequest,
	yard: UpgradeRolloutYard,
	targetRelease: string,
): PreflightResult {
	const compatibility = parseCompatibilityInputs(
		JSON.parse(JSON.stringify(request.compatibility)),
	);
	const rollback = parseRollbackEvidence(
		JSON.parse(JSON.stringify(request.rollback)),
	);
	const report = evaluateUpgradeDryRun({ ...request, compatibility, rollback });
	const reportDigest = report.digest;
	const { currentVersion, targetVersion, deploymentMode, backupPrerequisite } =
		compatibility;
	if (currentVersion === targetRelease) {
		return { status: "already-upgraded", reportDigest };
	}
	const { failure } = report.migrationPlan;
	const refusals: readonly (readonly [boolean, string])[] = [
		[failure !== undefined, `migration-failed: ${failure?.reason}`],
		[
			targetVersion !== targetRelease,
			`target-release-mismatch: preflight covers ${targetVersion}, not ${targetRelease}`,
		],
		[
			compatibility.contractCompatibility === "needs-review",
			"contract-compatibility-needs-review",
		],
		[
			report.unsupportedPath !== null,
			`unsupported-path: ${report.unsupportedPath?.reason}`,
		],
		[
			deploymentMode !== "self-host-yard" &&
				deploymentMode !== "hosted-control-plane",
			`deployment-mode-unsupported: ${deploymentMode}`,
		],
		[
			rollback.state !== "available" && rollback.state !== "recoverable",
			`rollback-not-available: ${rollback.state}`,
		],
		[rollback.immutableSetRef === null, "rollback-release-missing"],
		[
			yard.migrations.length > 0 && rollback.snapshotRef === null,
			"rollback-snapshot-missing",
		],
		[
			yard.migrations.length > 0 &&
				backupPrerequisite !== "required-and-satisfied" &&
				backupPrerequisite !== "required-but-missing",
			`backup-not-verified: ${backupPrerequisite}`,
		],
	];
	const [first, ...others] = [
		...report.blockedReasons,
		...refusals.flatMap(([refused, reason]) => (refused ? [reason] : [])),
	];
	return first === undefined
		? { status: "passed", fromRelease: currentVersion, reportDigest }
		: { status: "blocked", reasons: [first, ...others], reportDigest };
}
