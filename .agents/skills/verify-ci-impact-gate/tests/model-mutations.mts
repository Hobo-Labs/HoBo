import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const jar = process.env.TLA2TOOLS;
assert.ok(jar);
const scratch = mkdtempSync(join(tmpdir(), "hobo-impact-gate-model-"));
try {
	const models = {
		ImpactGate: {
			CheckSubset: "WorkCannotGrow",
			KeepGate: "Sound",
			UniqueShard: "ExactOnce",
			RequireKnownDiff: "Sound",
		},
		ColdMergeGate: {
			RequireIdentity: "TrustedScope",
			HonorCache: "UsesCache",
			RequireBuild: "CheckedGeneratedFiles",
			RequireToolchain: "VersionToolReady",
			RequireContracts: "ContractBarrier",
			RequireActionLock: "ActionLockBarrier",
			RequirePlugin: "PluginBarrier",
			EnforceDeadline: "TimeBudget",
		},
		CacheReuse: {
			VerifyIdentity: "NoUnsafeReuse",
			RequireSuccess: "NoUnsafeReuse",
			UseEligible: "MaximalReuse",
		},
		WorkspaceCheckpoints: {
			BuildBarrier: "NoTestBeforeBuild",
			CompleteEvidence: "NoIncompleteCheckpoint",
			RetainGate: "PreserveChecks",
			IndependentScratch: "NoUnsafeScratch",
			NoBlindCache: "NoStaleTestCache",
		},
		FabricRunLifecycle: {
			RequireUniqueArtifact: "NoUnsafeReuse",
			RequireGreenSource: "NoUnsafeReuse",
			RequireBinding: "NoUnsafeReuse",
			RetainPlanOnTimeout: "KeepPlanOnUnavailableEvidence",
			RequireSuccessfulRun: "NoSuccessAfterFailure",
			RequireSuccessfulCheckpoint: "NoCheckpointAfterFailure",
			RequireCompleteRun: "SuccessRequiresCoverage",
		},
		McpReleaseHandoff: {
			VerifyCli: "VerifiedCli",
			RequireChecks: "PreservesLiveChecks",
			SkipWorkspaceSetup: "NoWorkspaceSetup",
			VerifyLoadedImage: "MatchingImage",
			ReuseMatchingImage: "MaximalImageReuse",
		},
		StableReleaseFanout: {
			CheckAllResults: "EveryJournalSettled",
			RequirePass: "FailuresPreventTag",
			IsolateJournals: "SharedJournalsSerialize",
			CheckCapacity: "BoundedFanout",
		},
		ReleaseStage: {
			KeepDevelopmentCoverage: "DevelopmentCoverage",
			IsolateReleaseStage: "ReleaseIsolation",
			BindReleaseRevision: "CandidateRevision",
			RequireCandidatePass: "CandidateRequired",
			RequireAllReports: "ReportCompletion",
		},
	};
	for (const [model, invariants] of Object.entries(models)) {
		const filename = `${model}.tla`;
		copyFileSync(
			fileURLToPath(new URL(`../models/${filename}`, import.meta.url)),
			join(scratch, filename),
		);
		for (const [badFlag, invariant] of Object.entries(invariants)) {
			const flags = Object.keys(invariants).map(
				(flag) => `${flag} = ${flag !== badFlag ? "TRUE" : "FALSE"}`,
			);
			writeFileSync(
				join(scratch, "Mutant.cfg"),
				`CONSTANTS ${flags.join("\n")}\nSPECIFICATION Spec\nINVARIANT ${invariant}\nCHECK_DEADLOCK FALSE\n`,
			);
			const result = spawnSync(
				"java",
				[
					"-Xmx512m",
					"-XX:+UseParallelGC",
					"-cp",
					jar,
					"tlc2.TLC",
					"-workers",
					"1",
					"-metadir",
					join(scratch, `${model}-${badFlag}-states`),
					"-config",
					"Mutant.cfg",
					filename,
				],
				{
					cwd: scratch,
					encoding: "utf8",
				},
			);
			if (result.error) throw result.error;
			assert.notEqual(result.status, 0);
			assert.match(
				result.stdout,
				new RegExp(`Invariant ${invariant} is violated`, "u"),
				`${badFlag} exited ${result.status ?? result.signal}\n${result.stdout}\n${result.stderr}`,
			);
			console.log(`Expected counterexample for ${badFlag}: ${invariant}`);
		}
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
