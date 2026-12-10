const harnessScriptNames = new Set([
	"actions-lock",
	"attestation",
	"attested-jobs",
	"betterleaks-main-scan",
	"bounded-tlc",
	"build-release-browser-wit-on-runner",
	"ci-fabric-concurrency",
	"ci-health",
	"ci-lanes",
	"ci-lanes-output",
	"ci-runner-image-contract",
	"ci-trace-action",
	"dependent-tests",
	"dev-env-bootstrap",
	"draft-pull-request-workflows",
	"fleet-signoff",
	"github-merge-group",
	"github-pr-target",
	"github-status-permission",
	"job-scope",
	"lane-checkpoints",
	"lint-actions-runner",
	"local-merge-group",
	"local-pool-docker-jobs",
	"main-gate-plan-install-free",
	"main-plan-merge-queue-reuse",
	"main-workspace-affected",
	"main-workspace-shard-capacity",
	"model-check",
	"plan-replay",
	"pr-batch-route",
	"pricing-workflow-model-trigger",
	"release-contract-vitest-scope",
	"release-freight",
	"release-freight-cli",
	"release-freight-realize",
	"release-integration-job",
	"release-integration-timeout",
	"release-oci-attest-contract",
	"release-relevant-push",
	"release-sparse-cone",
	"runner-integrations-enabled",
	"scripts-test-selection",
	"scripts-tests-job",
	"sdk-publication-guard",
	"stage-release-oci-app.deploy-integration",
	"state-machine-scope",
	"trusted-route",
	"verify-all-state-machines",
	"verify-attestation",
	"verify-relay-dispatch",
	"workflow-job-timeouts",
	"workspace-test-durations",
]);

const harnessScriptFamily =
	/^(?:local-attest(?:-|$)|merge-group-|merge-queue-)/u;

const harnessRoot = new Set([
	"test/actions-policy.test.ts",
	"test/designer-council-relevant-check.test.ts",
	"test/fleet-enrollment-scorecard.eval.test.ts",
	"test/release-provider-yards.test.ts",
	"apps/cd/test/evals/owner-ceremony-smoke.eval.test.ts",
	"apps/cli/test/cd-md-examples.test.ts",
	"apps/cli/test/release-integration-lane.test.ts",
	"test/relevant-check-policy.test.ts",
]);

export function isManualVerificationTest(file: string): boolean {
	if (harnessRoot.has(file) || file.startsWith("apps/cli/test/harness/"))
		return true;
	const name = /^scripts\/test\/([^/]+)\.test\.ts$/u.exec(file)?.[1];
	return (
		name !== undefined &&
		(harnessScriptNames.has(name) || harnessScriptFamily.test(name))
	);
}

export function isWorkspaceModelInput(path: string, dir: string): boolean {
	return (
		path.startsWith(`${dir}/model/`) &&
		/^(?:check-[a-z0-9-]+\.mts|[A-Za-z0-9_-]+\.(?:cfg|tla))$/u.test(
			path.slice(dir.length + "/model/".length),
		)
	);
}
