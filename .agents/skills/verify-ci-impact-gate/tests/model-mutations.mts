import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runModelCheckAsync } from "@hobo/model-check";

const jobs = Number(process.env.FORMAL_MODEL_JOBS ?? 2);
assert.ok(Number.isInteger(jobs) && jobs >= 1 && jobs <= 99);

const scratch = mkdtempSync(join(tmpdir(), "hobo-impact-gate-model-"));
try {
	const models = {
		RunnerParity: {
			BindTree: "SameTree",
			BindBase: "SameBase",
			RequireFrozen: "FrozenInstall",
			RequireBuild: "CleanOutputs",
			RequireOwners: "OwnerCoverage",
			RequirePromotion: "FullDiff",
			RequireWide: "WideCoverage",
			ManualOnly: "ManualProof",
			RejectFailure: "NoKnownFailure",
		},
		ImpactGate: {
			CheckSubset: "WorkCannotGrow",
			KeepGate: "Sound",
			UniqueShard: "ExactOnce",
			RequireKnownDiff: "Sound",
			RequireReconstruction: "ReconstructionSafe",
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
		RootTypecheck: {
			RequireCold: "ColdOnly",
			RequireClosure: "ClosedGraph",
			RequireNative: "Prerequisites",
			RequireBatch: "Prerequisites",
			RequireRoot: "FreshRoot",
		},
		CacheReuse: {
			VerifyIdentity: "NoUnsafeReuse",
			RequireSuccess: "NoUnsafeReuse",
			UseEligible: "MaximalReuse",
		},
		ValidationPool: {
			RequirePlan: "ExactAssignment",
			RequireSuccess: "SuccessfulWorkers",
			RequireCoverage: "CoveredSuites",
			RequireIndependent: "SharedSuitesJoined",
			RequireRevision: "SameRevision",
			RequireRuntime: "CompatibleCheckpoint",
		},
		SuiteReuse: {
			RequirePR: "CurrentPullRequest",
			RequireBatch: "SuccessfulBatch",
			RequireWhole: "CompleteSuite",
			RequireEquivalent: "PreserveOtherChecks",
		},
		WorkspaceCheckpoints: {
			BuildBarrier: "NoTestBeforeBuild",
			CompleteEvidence: "NoIncompleteCheckpoint",
			RetainGate: "PreserveChecks",
			IndependentScratch: "NoUnsafeScratch",
			NoBlindCache: "NoStaleTestCache",
			ShareBuild: "OneSharedBuild",
			RespectCapacity: "WorkerCapacity",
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
			PreserveHostedPins: "HostedRunnerCanBuild",
		},
		StableReleaseFanout: {
			CheckAllResults: "EveryJournalSettled",
			RequirePass: "FailuresPreventTag",
			IsolateJournals: "SharedJournalsSerialize",
			CheckCapacity: "BoundedFanout",
		},
		SkipPropagation: {
			PartsStatusFunction: "MergeGroupSound",
			GateStatusFunction: "MergeGroupSound",
			GateAlways: "GateSound",
			GateReadsPlan: "GateSound",
			GateReadsParts: "GateSound",
			GateReadsDocker: "GateSound",
		},
		VerdictPath: {
			StopSiblings: "KnownFailureNeedsOnlyTheGate",
			SkipKnownVerdict: "KnownFailureNeedsOnlyTheGate",
			IgnoreStoppedSiblings: "LostRunnerIsRetried",
		},
		ReleaseStage: {
			KeepAffectedCandidate: "AffectedCandidate",
			KeepHarnessManual: "ManualIsolation",
			RequireScheduledQualification: "ProductionAdmission",
			BindReleaseRevision: "CandidateRevision",
			RequireCandidatePass: "CandidateRequired",
			RequireAllReports: "ReportCompletion",
			PreserveLegacyConclusion: "QueueAdmission",
			RequirePackAfterCandidate: "PackedCandidate",
		},
	};
	for (const [model, invariants] of Object.entries(models)) {
		const filename = `${model}.tla`;
		const source = fileURLToPath(new URL(`../models/${filename}`, import.meta.url));
		const cases = Object.entries(invariants);
		const pending = cases.values();
		async function worker() {
			for (const [badFlag, invariant] of pending) {
				const cwd = join(scratch, `${model}-${badFlag}`);
				mkdirSync(cwd);
				copyFileSync(source, join(cwd, filename));
				const flags = Object.keys(invariants).map(
					(flag) => `${flag} = ${flag !== badFlag ? "TRUE" : "FALSE"}`,
				);
				writeFileSync(
					join(cwd, "Mutant.cfg"),
					`CONSTANTS ${flags.join("\n")}\nSPECIFICATION Spec\nINVARIANT ${invariant}\nCHECK_DEADLOCK FALSE\n`,
				);
				const result = await runModelCheckAsync(
					[
						"-workers",
						"1",
						"-metadir",
						join(cwd, "states"),
						"-config",
						"Mutant.cfg",
						filename,
					],
					{ cwd },
				);
				if (result.error) throw result.error;
				assert.equal(result.signal, null);
				assert.notEqual(result.status, 0);
				assert.match(
					result.stdout,
					new RegExp(`Invariant ${invariant} is violated`, "u"),
					`${badFlag} exited ${result.status ?? result.signal}\n${result.stdout}\n${result.stderr}`,
				);
			}
		}
		const results = await Promise.allSettled(
			Array.from({ length: Math.min(jobs, cases.length) }, worker),
		);
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
		for (const [badFlag, invariant] of cases)
			console.log(`Expected counterexample for ${badFlag}: ${invariant}`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
