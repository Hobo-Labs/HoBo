import "./setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, test, vi } from "vitest";

beforeAll(() => {
	vi.stubEnv("HOBO_TURBO_CONCURRENCY", "");
});

afterAll(() => {
	vi.unstubAllEnvs();
});

import { findCaseCollisions } from "../scripts/checks/case-collisions.js";
import { readWorkspace, selectBuild } from "../scripts/dev/build-workspace.mts";
import {
	type Check,
	namesTsAutocode,
	selectRelevantChecks,
} from "../scripts/dev/relevant-check-policy.js";
import {
	integrationChecks,
	rootScripts,
	selectWholeRepoChecks,
	WHOLE_REPO_CHECKS,
	wholeRepoCheckFindings,
} from "../scripts/dev/whole-repo-checks.mts";
import {
	CODEGEN_SHARED_PATHS,
	CODEGEN_VERSION_FILES,
} from "../scripts/lib/codegen-inputs.mts";

function plan(files: string[], overrides = {}) {
	return selectRelevantChecks({
		files,
		base: "origin/main",
		...overrides,
	});
}

function isAllPackageTurbo(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") ===
			"exec turbo run build typecheck test --filter=[HEAD^...HEAD] --concurrency=100%"
	);
}

function isGlobalUnit(check: Check) {
	return check.command === "pnpm" && check.args.join(" ") === "run test:unit";
}

function isGlobalContract(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run test:contract"
	);
}

function isGlobalContractConsumer(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") === "run test:contract:consumer"
	);
}

function isGlobalContractProvider(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") === "run test:contract:provider"
	);
}

function isSelectedTests(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "test:changed"
	);
}

function selectsWorkspaceTests(
	result: { checks: Check[]; workspaces: string[] },
	workspace: string,
) {
	return (
		result.workspaces.includes(workspace) && result.checks.some(isSelectedTests)
	);
}

function isScriptsLane(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run test:scripts"
	);
}

test("pr_gate_validation leaves workspace and scripts lanes to dedicated jobs; pr_gate_plan runs none", () => {
	const files = [
		"packages/internal/ci/core/src/index.ts",
		"scripts/example.ts",
	];
	const normal = plan(files);
	const external = plan(files, { workspaceTestsCoveredExternally: true });
	assert.ok(normal.checks.some(isSelectedTests));
	assert.ok(normal.checks.some(isScriptsLane));
	assert.ok(!external.checks.some(isSelectedTests));
	assert.ok(!external.checks.some(isScriptsLane));
	assert.deepEqual(external.workspaces, normal.workspaces);
	assert.deepEqual(
		external.checks,
		normal.checks.filter(
			(check) => !isSelectedTests(check) && !isScriptsLane(check),
		),
	);
});

test("a change to scripts, root tests or .github selects the scripts lane once", () => {
	for (const file of [
		"scripts/ci/route-runner.mts",
		"scripts/test/route-runner.test.ts",
		"test/actions-policy.test.ts",
		".github/workflows/hobo-ci.yml",
		".github/actions/route-runner/action.yml",
	]) {
		const { checks } = plan([file]);
		assert.equal(checks.filter(isScriptsLane).length, 1, file);
	}
});

test("the scripts lane is not selected for other paths, a staged commit, or CI", () => {
	for (const file of [
		"packages/internal/ci/core/src/index.ts",
		"docs/ci/performance.md",
		"scriptsx/example.ts",
		"testing/example.ts",
	])
		assert.ok(!plan([file]).checks.some(isScriptsLane), file);
	assert.ok(
		!plan(["scripts/example.ts"], { staged: true }).checks.some(isScriptsLane),
	);
	assert.ok(
		!plan(["scripts/example.ts"], {
			workspaceTestsCoveredExternally: true,
		}).checks.some(isScriptsLane),
	);
});

test("promotion runs the root tests and typecheck for harness edits", () => {
	const files = [
		"scripts/test/ci-lanes.test.ts",
		"scripts/test/draft-pull-request-workflows.test.ts",
		"packages/internal/providers/cloud/aws-yard/test/aws-budget-emulator.test.ts",
		"packages/internal/economics/pricing/README.md",
	];
	const fullRoot = (check: Check) => check.args.join(" ") === "run test:root";
	const typecheck = (check: Check) => check.args.includes("typecheck:root");
	const promotion = { promotion: true, workspaceTestsCoveredExternally: true };
	assert.ok(plan(files, promotion).checks.some(standardsCheck));
	for (const input of [
		"test/actions-policy.test.ts",
		"scripts/ci/workflow.mts",
		"scripts/ci/ci-lanes.mts",
		"scripts/ci/lane-checkpoints.mts",
		"scripts/ci/validation-pool.mts",
		"scripts/dev/run-tests.ts",
		"scripts/test/product-boundary.test.ts",
		"test/iac-alchemy-integration.test.ts",
		"turbo.json",
	]) {
		const { checks } = plan([...files, input], promotion);
		assert.equal(checks.filter(fullRoot).length, 1, input);
		assert.equal(checks.filter(typecheck).length, 1, input);
	}
});

test("a CUE generator change runs its conformance suite", () => {
	const conformance = (files: string[]) =>
		plan(files, { promotion: true }).checks.filter(
			({ command }) => command === "go",
		).length;
	assert.equal(conformance(["tools/cue-ts/generate.go"]), 1);
	assert.equal(conformance(["tools/fuzz/src/index.ts"]), 0);
});

test("lint rules and CUE tools are type-checked without the root tests", () => {
	const named = (name: string) => (check: Check) => check.args.includes(name);
	for (const input of [
		"tools/oxlint/anti-slop-hobo/rules/require-loopback-guard.ts",
		"tools/cue-ts/verdicts.mts",
		"oxlint.config.ts",
		"vitest.coverage.config.ts",
		"tools/fuzz/vitest.config.ts",
		".github/actions/hobo-checkout/repo-checkout.mts",
		".optimizexp/features/cli-product/steps/implementations.ts",
		"packages/internal/fleet/authority/deploy/test/assets.test.ts",
	]) {
		const staged = plan([input], { staged: true }).checks;
		assert.equal(staged.filter(named("typecheck:root")).length, 1, input);
		assert.equal(staged.filter(named("test:root")).length, 0, input);
		const promoted = plan([input], { promotion: true }).checks;
		assert.equal(promoted.filter(named("typecheck:root")).length, 1, input);
	}
	assert.equal(
		plan(["tools/fuzz/src/index.ts"]).checks.filter(named("typecheck:root"))
			.length,
		0,
	);
});

function standardsCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "standards:check"
	);
}

function lintCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "lint:all"
	);
}

function konsistentCheck(check: Check) {
	return check.command === "pnpm" && check.args.join(" ") === "run konsistent";
}

test("root script-only package changes do not select all-package Turbo", () => {
	const { checks } = plan(["package.json"], {
		rootPackageJsonScriptsOnlyChanged: true,
	});

	assert.equal(checks.some(isAllPackageTurbo), false);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:root"),
		true,
	);
});

test("lockfile importer-only changes do not select all-package Turbo", () => {
	const { checks } = plan(["pnpm-lock.yaml"]);

	assert.equal(checks.some(isAllPackageTurbo), false);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run install:check"),
		true,
	);
});

test("--build still selects all-package Turbo", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"], {
		includeBuild: true,
	});

	assert.equal(checks.some(isAllPackageTurbo), true);
});

test("root dependency and task-graph config changes do not select all-package Turbo by default", () => {
	const dependencyPlan = plan(["package.json"], {
		rootPackageJsonScriptsOnlyChanged: false,
	});
	const configPlan = plan(["turbo.json"], {
		rootPackageJsonScriptsOnlyChanged: true,
	});

	assert.equal(dependencyPlan.checks.some(isAllPackageTurbo), false);
	assert.equal(configPlan.checks.some(isAllPackageTurbo), false);
	assert.equal(
		dependencyPlan.checks.some(
			(check) => check.args.join(" ") === "run install:check",
		),
		true,
	);
	assert.equal(
		configPlan.checks.some(
			(check) => check.args.join(" ") === "run install:check",
		),
		true,
	);
});

test("worktree relevant checks pass standards base without staged mode", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"]);
	const check = checks.find(standardsCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--staged"), false);
	assert.equal(check.args.includes("--base=origin/main"), true);
});

test("staged relevant checks pass staged mode to standards", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"], {
		staged: true,
	});
	const check = checks.find(standardsCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--staged"), true);
	assert.equal(check.args.includes("--base=origin/main"), true);
});

test("all changed scopes select the shared source policy with the correct snapshot", () => {
	for (const files of [
		["packages/internal/core/commands/src/index.ts"],
		["docs/usage.md"],
	]) {
		const committed = plan(files).checks.find(
			(check) => check.args[1] === "source:guard",
		);
		const staged = plan(files, { staged: true }).checks.find(
			(check) => check.args[1] === "source:guard",
		);
		assert.deepEqual(committed?.args, [
			"run",
			"source:guard",
			"--",
			"--base=origin/main",
		]);
		assert.deepEqual(staged?.args, ["run", "source:guard", "--", "--staged"]);
	}
});

test("source changes select one lint lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"]);

	assert.equal(checks.filter(lintCheck).length, 1);
});

test("Biome config changes select the lint lane", () => {
	const { checks } = plan(["biome.json"]);

	assert.equal(checks.some(lintCheck), true);
});

test("source changes select the lint lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"]);
	const check = checks.find(lintCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--base=origin/main"), true);
	assert.equal(check.args.includes("--staged"), false);
});

test("automation changes select the lint lane", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"]);

	assert.equal(checks.some(lintCheck), true);
});

test("oxlint config changes select the lint lane", () => {
	const { checks } = plan(["oxlint.config.ts"]);

	assert.equal(checks.some(lintCheck), true);
});

test("vendored anti-slop plugin changes select the lint lane", () => {
	const { checks } = plan(["tools/oxlint/anti-slop/index.ts"]);

	assert.equal(checks.some(lintCheck), true);
});

test("staged source changes pass --staged to the lint lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"], {
		staged: true,
	});
	const check = checks.find(lintCheck);

	assert.ok(check);
	assert.equal(check.args.includes("--staged"), true);
	assert.equal(check.args.includes("--base=origin/main"), false);
});

test("docs-only changes do not select the lint lane", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"]);

	assert.equal(checks.some(lintCheck), false);
});

test("docs-only changes select the technical standards check", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"]);

	assert.equal(checks.some(standardsCheck), true);
});

test("source changes select the konsistent structural lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"], {
		staged: true,
	});

	assert.equal(checks.some(konsistentCheck), true);
});

test("konsistent.json changes select the konsistent structural lane", () => {
	const { checks } = plan(["konsistent.json"], { staged: true });

	assert.equal(checks.some(konsistentCheck), true);
});

test("a docs-only commit does not select the konsistent structural lane", () => {
	const { checks } = plan(["docs/development/agent-tooling.md"], {
		staged: true,
	});

	assert.equal(checks.some(konsistentCheck), false);
});

test("move-only package files can be excluded from workspace tests", () => {
	const { checks, workspaces } = plan(
		["packages/example/example-proof/src/index.ts"],
		{
			workspacePackageExists: (workspace: string) =>
				workspace === "packages/example/example-proof",
			workspaceTestFiles: [],
		},
	);

	assert.deepEqual(workspaces, []);
	assert.equal(
		checks.some((check) =>
			check.args.includes("./packages/example/example-proof"),
		),
		false,
	);
});

test("package Pact changes stay on workspace tests instead of selecting global contract sweep", () => {
	const { checks } = plan([
		"packages/internal/economics/broker/contracts/pacts/broker_receipt_integrity.pact.json",
	]);

	assert.equal(checks.some(isGlobalContract), false);
	assert.equal(checks.some(isSelectedTests), true);
});

test("hosted checks guard static Pact additions outside source directories", () => {
	for (const file of [
		"station.pact.json",
		"docs/example.PACT.JSON",
		'"docs/Caf\\303\\251.pact.json"',
	]) {
		const { checks } = plan([file], {
			promotion: true,
			workspaceTestsCoveredExternally: true,
		});
		assert.deepEqual(checks.find(architectureGuardCheck)?.args, [
			"run",
			"architecture:guard",
			"--",
			"--base=origin/main",
		]);
	}
});

test("shared Pact changes do not select global contract sweeps by default", () => {
	const { checks } = plan(["tests/pacts/runtime-provider.pact.json"]);

	assert.equal(checks.some(isGlobalContract), false);
	assert.equal(checks.some(isGlobalContractConsumer), false);
	assert.equal(checks.some(isGlobalContractProvider), false);
});

test("shared Pact final validation can opt into broad contract sweeps", () => {
	const { checks } = plan(["tests/pacts/runtime-provider.pact.json"], {
		includeBroadSweeps: true,
	});

	assert.equal(checks.some(isGlobalContract), false);
	assert.equal(checks.some(isGlobalContractConsumer), true);
	assert.equal(checks.some(isGlobalContractProvider), true);
});

test("root schema changes do not select broad contract sweeps by default", () => {
	const { checks } = plan(["contracts/runtime/runtime.proto"]);

	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:schema"),
		true,
	);
	assert.equal(checks.some(isGlobalContractConsumer), false);
	assert.equal(checks.some(isGlobalContractProvider), false);
});

test("a CUE change runs the check that holds its formatting, once", () => {
	const doctors = (file: string, staged: boolean) =>
		plan([file], { staged }).checks.filter(
			({ args }) => args.join(" ") === "run tools:doctor",
		).length;
	for (const file of [
		"contracts/runtime/runtime.cue",
		"packages/internal/core/kernel/data-models/core.cue",
	])
		for (const staged of [true, false])
			assert.equal(doctors(file, staged), 1, `${file} staged=${staged}`);
	assert.equal(
		doctors("packages/internal/core/kernel/data-models/core.proto", true),
		0,
	);
});

test("root schema final validation can opt into broad contract sweeps", () => {
	const { checks } = plan(["contracts/runtime/runtime.proto"], {
		includeBroadSweeps: true,
	});

	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:schema"),
		true,
	);
	assert.equal(checks.some(isGlobalContractConsumer), true);
	assert.equal(checks.some(isGlobalContractProvider), true);
});

test("oversized workspace selections batch into one selection run instead of a global unit sweep", () => {
	const files = Array.from({ length: 520 }, (_, index) => {
		const slug = `very-long-package-name-${index.toString().padStart(4, "0")}-with-contract-fixtures-and-tests`;
		return `packages/internal/core/${slug}/test/package.test.ts`;
	});
	const { checks, workspaces } = plan(files, {
		workspacePackageExists: () => true,
	});
	const workspaceTestChecks = checks.filter(isSelectedTests);

	assert.equal(workspaces.length, 520);
	assert.equal(checks.some(isGlobalUnit), false);
	assert.equal(workspaceTestChecks.length, 1);
	assert.deepEqual(workspaceTestChecks[0]?.args, [
		"run",
		"test:changed",
		"--",
		"--base=origin/main",
	]);
});

test("package tests are delegated to import-graph test selection", () => {
	const result = plan(["packages/internal/economics/broker/src/index.ts"]);

	assert.equal(
		selectsWorkspaceTests(result, "packages/internal/economics/broker"),
		true,
	);
});

test("a workspace's Vitest config change runs that workspace's tests", () => {
	const result = plan(["packages/internal/cd/core/vitest.config.ts"]);

	assert.equal(
		selectsWorkspaceTests(result, "packages/internal/cd/core"),
		true,
	);
});

test("case-collision helper reports tracked paths that differ only by case", () => {
	assert.deepEqual(
		findCaseCollisions([
			"docs/ARCHITECTURE.md",
			"docs/architecture.md",
			"src/ok.ts",
		]),
		[["docs/architecture.md", "docs/ARCHITECTURE.md"]],
	);
	assert.deepEqual(
		findCaseCollisions(["docs/architecture.md", "src/ok.ts"]),
		[],
	);
});

function architectureGuardCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args[0] === "run" &&
		check.args[1] === "architecture:guard"
	);
}

test("bindle manifest changes select bounded property oracles", () => {
	const { checks, workspaces } = plan(
		["packages/internal/core/bindles/src/manifest/manifest.ts"],
		{ workspacePackageExists: () => true },
	);

	assert.deepEqual(workspaces, ["packages/internal/core/bindles"]);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:property"),
		true,
	);
});

test("fuzz package changes rely on workspace tests instead of a second property lane", () => {
	const { checks, workspaces } = plan(["tools/fuzz/src/model.ts"], {
		workspacePackageExists: () => true,
	});

	assert.deepEqual(workspaces, ["tools/fuzz"]);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "tools/fuzz"),
		true,
	);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:property"),
		false,
	);
});

test("public entry points select their owning workspace at every depth", () => {
	const { workspaces } = plan([
		"packages/internal/providers/bindles/hono/src/index.ts",
		"packages/core/index.ts",
		"packages/engine/policy/cedar/index.ts",
		"packages/platform-sdk/providers/aws/index.ts",
	]);
	assert.deepEqual([...workspaces].sort(), [
		"packages/core",
		"packages/engine",
		"packages/internal/providers/bindles/hono",
		"packages/platform-sdk",
	]);
});

test("production package source changes select architecture guard and workspace tests", () => {
	const { checks, workspaces } = plan(
		["packages/internal/core/kernel/src/index.ts"],
		{
			workspacePackageExists: () => true,
		},
	);

	assert.deepEqual(workspaces, ["packages/internal/core/kernel"]);
	assert.equal(checks.some(architectureGuardCheck), true);
	assert.equal(
		selectsWorkspaceTests(
			{ checks, workspaces },
			"packages/internal/core/kernel",
		),
		true,
	);
});

test("staged changes select tests from the staged tree", () => {
	for (const file of [
		"apps/relay/test/example.test.ts",
		"packages/internal/core/commands/test/example.test.ts",
		"packages/internal/economics/broker/test/example.test.ts",
	]) {
		const { checks } = plan([file], {
			staged: true,
			workspacePackageExists: () => true,
		});
		const selection = checks.filter(isSelectedTests);
		assert.equal(selection.length, 1, file);
		assert.deepEqual(selection[0]?.args.slice(2), ["--", "--staged"], file);
	}
});

test("examples package source changes select architecture guard and workspace tests", () => {
	const { checks, workspaces } = plan(["examples/hello-bindle/src/main.ts"], {
		workspacePackageExists: () => true,
	});

	assert.deepEqual(workspaces, ["examples/hello-bindle"]);
	assert.equal(checks.some(architectureGuardCheck), true);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "examples/hello-bindle"),
		true,
	);
});

test("try-site app definitions select their workspace tests", () => {
	const { workspaces, checks } = plan(
		["examples/try-site/apps/hello-world/app.ts"],
		{
			workspacePackageExists: () => true,
		},
	);

	assert.deepEqual(workspaces, ["examples/try-site"]);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "examples/try-site"),
		true,
	);
});

test("site source changes select its workspace tests and typecheck", () => {
	const { checks, workspaces } = plan(["apps/site/src/lib/examples/guide.ts"], {
		workspacePackageExists: () => true,
	});

	assert.deepEqual(workspaces, ["apps/site"]);
	assert.equal(checks.some(architectureGuardCheck), true);
	assert.equal(
		selectsWorkspaceTests({ checks, workspaces }, "apps/site"),
		true,
	);
	assert.equal(
		checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") ===
					"exec turbo run typecheck --filter=./apps/site --output-logs=new-only --concurrency=100%",
		),
		true,
	);
});

test("production package schema changes select workspace tests instead of root schema lane", () => {
	const { checks, workspaces } = plan(
		["packages/internal/core/kernel/data-models/core.proto"],
		{ workspacePackageExists: () => true },
	);

	assert.deepEqual(workspaces, ["packages/internal/core/kernel"]);
	assert.equal(
		checks.some((check) => check.args.join(" ") === "run test:schema"),
		false,
	);
	assert.equal(
		selectsWorkspaceTests(
			{ checks, workspaces },
			"packages/internal/core/kernel",
		),
		true,
	);
});

test("root script and test changes select the root typecheck lane", () => {
	const { checks } = plan(["scripts/dev/run-relevant-checks.ts"]);

	assert.equal(
		checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") ===
					"exec turbo run typecheck:root --output-logs=new-only --concurrency=100%",
		),
		true,
	);
});

const typechecksSkills = (checks: readonly Check[]) =>
	checks.some(
		(check) =>
			check.command === "pnpm" &&
			check.args.join(" ") === "run typecheck:skills",
	);

test("skill TypeScript and its shared inputs select the skills typecheck", () => {
	assert.equal(
		typechecksSkills(
			plan([".agents/skills/verify-outbox-lease/models/view.mts"]).checks,
		),
		true,
	);
	assert.equal(typechecksSkills(plan(["vitest.config.ts"]).checks), true);
	assert.equal(
		typechecksSkills(
			plan([".agents/skills/verify-outbox-lease/VERIFY.md"]).checks,
		),
		false,
	);
});

test("nested production category packages resolve to their own workspace", () => {
	const workspace = "packages/internal/runtime/local";
	const { checks, workspaces } = plan([`${workspace}/src/host.ts`], {
		workspacePackageExists: (candidate: string) => candidate === workspace,
	});

	assert.deepEqual(workspaces, [workspace]);
	assert.equal(selectsWorkspaceTests({ checks, workspaces }, workspace), true);
});

function isBehaviorLane(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run test:behavior"
	);
}

test("editing a feature file trips the behavior lane", () => {
	const { checks } = plan([
		"examples/cd-conformance-kit/features/cd-fleet.feature",
	]);
	assert.ok(checks.some(isBehaviorLane));
});

test("editing a step definition trips the behavior lane", () => {
	const { checks } = plan([
		"examples/cd-conformance-kit/features/steps/cd.steps.ts",
	]);
	assert.ok(checks.some(isBehaviorLane));
});

test("the behavior lane builds its dependencies first, serially", () => {
	const { checks } = plan([
		"examples/cd-conformance-kit/features/cucumber.yaml",
	]);
	assert.ok(checks.some(isBehaviorLane));
	const build = checks.find(
		(check) =>
			check.args.join(" ").startsWith("exec turbo run build") &&
			check.args.includes("--filter=@hobo/testing-conformance^..."),
	);
	assert.equal(build?.serial, true);
});

test("the behavior lane also builds what the step definitions import", () => {
	const { checks } = plan([
		"examples/cd-conformance-kit/features/cucumber.yaml",
	]);
	const build = checks.find(
		(check) =>
			check.args.join(" ").startsWith("exec turbo run build") &&
			check.args.includes("--filter=@hobo/testing-conformance^..."),
	);
	assert.ok(build?.args.includes("--filter=@hobo/testing-conformance^..."));
	assert.ok(
		build?.args.includes("--filter=@hobo/example-cd-conformance-kit^..."),
	);
});

test("the CI parity features run in their own lane, not the behavior lane", () => {
	const { checks } = plan(["apps/cli/features/ci-parity/routing.feature"]);
	assert.equal(checks.some(isBehaviorLane), false);
	assert.ok(
		checks.some((check) => check.args.join(" ") === "run test:ci-parity"),
	);
});

test("pattern-catalog atom Gherkin is fixture data, not the repo behavior lane", () => {
	const { checks } = plan([
		"packages/internal/core/patterns/atoms/openfeature.flag/features/flag.feature",
	]);
	assert.equal(checks.some(isBehaviorLane), false);
});

test("a package's own features run in that package's tests, not the root behavior lane", () => {
	const workspace = "packages/internal/fleet/authority";
	const { checks, workspaces } = plan(
		[`${workspace}/features/claims.feature`],
		{
			workspacePackageExists: (candidate: string) => candidate === workspace,
		},
	);
	assert.equal(checks.some(isBehaviorLane), false);
	assert.equal(selectsWorkspaceTests({ checks, workspaces }, workspace), true);
});

test("OptimizeXP evidence features use their own gate, not the root behavior lane", () => {
	const { checks } = plan([
		"packages/internal/core/commands/.optimizexp/features/new-project/new-project.feature",
	]);
	assert.equal(checks.some(isBehaviorLane), false);
	assert.ok(
		checks.some((check) => check.args.join(" ") === "run optimizexp:check"),
	);
});

test("promotion runs product behavior checks and leaves manual harness checks out", () => {
	const files = [
		".agents/skills/verify-ci-impact-gate/tests/model-mutations.mts",
		".github/workflows/hobo-ci.yml",
		"scripts/ci/state-machine-scope.mts",
		"apps/cli/features/ci-parity/README.md",
		"examples/cd-conformance-kit/features/cucumber.yaml",
	];
	const local = plan(files).checks;
	const promotion = selectRelevantChecks({
		files,
		base: "HEAD",
		promotion: true,
	}).checks;
	const isHarness = (check: Check) =>
		check.args.some((arg) =>
			/merge-group-gate\.test|state-machine-scope\.test|test:ci-parity|ci:parity-scorecard:check/u.test(
				arg,
			),
		);
	assert.ok(local.some(isHarness));
	assert.ok(typechecksSkills(local));
	assert.ok(!typechecksSkills(promotion));
	assert.ok(local.some((check) => check.args.includes("test:scripts")));
	assert.ok(!promotion.some((check) => check.args.includes("test:scripts")));
	assert.ok(!promotion.some(isHarness));
	assert.ok(!promotion.some((check) => check.args.includes("actions:lint")));
	assert.ok(promotion.some((check) => check.args.includes("test:behavior")));
});

test("editing examples/cd-conformance-kit/features/cucumber.yaml trips the behavior lane", () => {
	const { checks } = plan([
		"examples/cd-conformance-kit/features/cucumber.yaml",
	]);
	assert.ok(checks.some(isBehaviorLane));
});

test("unrelated docs edits do not trip the behavior lane", () => {
	const { checks } = plan(["docs/reference/glossary.md"]);
	assert.ok(!checks.some(isBehaviorLane));
});

function isParityScorecardCheck(check: Check) {
	return (
		check.command === "pnpm" &&
		check.args.join(" ") === "run ci:parity-scorecard:check"
	);
}

function behaviorBuild(checks: readonly Check[]) {
	return checks.find(
		(check) =>
			check.args.join(" ").startsWith("exec turbo run build") &&
			check.args.includes("--filter=@hobo/testing-conformance^..."),
	);
}

test("the behavior lane builds what the parity gauntlet's steps import", () => {
	const build = behaviorBuild(
		plan(["examples/cd-conformance-kit/features/cucumber.yaml"]).checks,
	);
	for (const filter of [
		"--filter=@hobo/cli^...",
		"--filter=@hobo/ci-gh-actions^...",
	])
		assert.ok(build?.args.includes(filter), filter);
});

test("a stale parity scorecard fails a gate", () => {
	for (const file of [
		"docs/ci/parity-scorecard.md",
		"apps/cli/features/ci-parity/cases.json",
		"apps/cli/features/ci-parity/routing.feature",
		"scripts/ci/parity-scorecard.mts",
		"packages/internal/ci/core/src/runner-order/answer.ts",
		"packages/internal/providers/ci/gh-actions/src/relay-answer/answerer.ts",
		"packages/internal/providers/ci/gh-actions/src/testing/github-simulator/index.ts",
		"apps/cli/src/ci-route.ts",
	]) {
		const { checks } = plan([file]);
		assert.ok(checks.some(isParityScorecardCheck), file);
		assert.equal(behaviorBuild(checks)?.serial, true, file);
	}
});

test("edits away from the CI packages leave the parity scorecard alone", () => {
	for (const file of [
		"docs/reference/glossary.md",
		"apps/cli/src/deploy.ts",
		"packages/internal/ci/core/README.md",
	])
		assert.equal(plan([file]).checks.some(isParityScorecardCheck), false, file);
});

function isOptimizexpLane(check: Check) {
	return (
		check.command === "pnpm" && check.args.join(" ") === "run optimizexp:check"
	);
}

test("global .optimizexp changes select the optimizexp drift lane", () => {
	const { checks, scopes } = plan([".optimizexp/personas/developer.md"]);
	assert.ok(checks.some(isOptimizexpLane));
	assert.ok(scopes.includes("optimizexp"));
});

test("project-local persona/feature changes select the optimizexp drift lane", () => {
	const { checks } = plan([
		"packages/internal/core/commands/.optimizexp/features/new-project/README.md",
	]);
	assert.ok(checks.some(isOptimizexpLane));
});

test("skill harness changes select the optimizexp drift lane", () => {
	for (const file of [
		".agents/skills/optimizexp/harness/generate-persona.mts",
		".claude/skills/optimizexp/harness/generate-persona.mts",
	]) {
		assert.ok(plan([file]).checks.some(isOptimizexpLane), file);
	}
});

test("consensus state and SDLC integration select the optimizexp gate", () => {
	for (const file of [
		".optimizexp/runs/run-1/consensus/review-1/state.json",
		".agents/skills/sdlc/references/finish.md",
		".claude/skills/sdlc/SKILL.md",
	]) {
		assert.ok(plan([file]).checks.some(isOptimizexpLane), file);
	}
});

test("OptimizeXP skill edits select the byte-identical mirror gate", () => {
	for (const file of [
		".agents/skills/optimizexp/references/design-council.md",
		".claude/skills/optimizexp/workflows/cross-agent/consensus-loop.mts",
	]) {
		const { checks } = plan([file]);
		assert.ok(
			checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run skills:mirror-check",
			),
			file,
		);
	}
});

test("any skill-tree edit selects the byte-identical mirror gate", () => {
	const { checks } = plan([".agents/skills/install-anti-slop/SKILL.md"]);

	assert.ok(
		checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") === "run skills:mirror-check",
		),
	);
});

test("agent-plugin changes select the Agent Plugins 1.0.0 gate", () => {
	for (const file of [
		"apps/agent-plugin/plugin.json",
		"apps/agent-plugin/mcp.json",
		"apps/agent-plugin/skills/hobo-setup/SKILL.md",
		"apps/agent-plugin/skills/hobo-setup/references/agent-tooling.md",
		"tools/agent-plugins/schemas/1.0.0/plugin.schema.json",
		"tools/agent-plugins/schemas/1.0.0/MANIFEST.sha256",
		"scripts/agent/check-plugin.ts",
		"scripts/lib/nbgv-release-version.mts",
		"tools/agent-skills/src/index.ts",
		"apps/ci/cli/src/hand-off-audit.ts",
		"apps/cli/src/bin/hobo-mcp.ts",
		"tools/agent-plugins/schemas/1.0.0/mcp.schema.json",
		"docs/development/agent-tooling.md",
		"version.json",
		".agents/skills/hobo-setup/SKILL.md",
		".agents/skills/hobo-setup/references/agent-tooling.md",
		".agents/skills/hobo-deploy/SKILL.md",
	]) {
		assert.ok(
			plan([file]).checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run agent-plugin:check",
			),
			file,
		);
	}
});

test("main CI skips the relevant-mode plugin check covered by the attestation step", () => {
	const { checks } = plan(["apps/agent-plugin/plugin.json"], {
		pluginCheckCoveredExternally: true,
	});
	assert.ok(
		!checks.some(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ") === "run agent-plugin:check",
		),
	);
});

test("unrelated docs, config, or skill edits do not select the Agent Plugins gate", () => {
	for (const file of [
		"docs/reference/glossary.md",
		"packages/internal/core/kernel/version.json",
		".agents/skills/install-anti-slop/SKILL.md",
		".agents/skills/hobo-setupx/SKILL.md",
	]) {
		assert.ok(
			!plan([file]).checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run agent-plugin:check",
			),
			file,
		);
	}
});

test("promotion reuses the same job's CLI build and still exercises the bundle", () => {
	const files = ["apps/cli/src/platform/compose.ts"];
	const options = {
		promotion: true,
		pluginCheckCoveredExternally: true,
		workspaceTestsCoveredExternally: true,
	};
	for (const built of [false, true]) {
		const { checks } = plan(files, { ...options, pluginBuildCompleted: built });
		assert.equal(
			checks.some((c) => c.args.includes("--filter=./apps/cli")),
			!built,
		);
		assert.equal(
			checks.filter((c) => c.args.includes("test/agent-plugin-bundle.test.ts"))
				.length,
			1,
		);
	}
});

test("bundle-input changes select the plugin bundle build and smoke test", () => {
	for (const file of [
		"apps/agent-plugin/src/bitwarden-sdk-napi.mts",
		"scripts/agent/build-plugin.mts",
	]) {
		const { checks } = plan([file], { staged: true });
		const buildLane = checks.find(
			(check) =>
				check.command === "pnpm" &&
				check.args.join(" ").includes("turbo") &&
				check.args.join(" ").includes("./apps/cli"),
		);
		const smokeLane = checks.find((check) =>
			check.args.join(" ").endsWith("test/agent-plugin-bundle.test.ts"),
		);
		assert.ok(buildLane, `${file}: build lane`);
		assert.equal(buildLane?.serial, true, `${file}: build serial`);
		assert.ok(smokeLane, `${file}: smoke lane`);
		assert.equal(smokeLane?.serial, true, `${file}: smoke serial`);
	}
});

test("plugin bundle test still runs when apps/cli co-changes", () => {
	const { checks } = plan(
		["apps/cli/src/foo.ts", "apps/agent-plugin/src/bitwarden-sdk-napi.mts"],
		{ staged: true },
	);
	assert.ok(
		checks.some((check) =>
			check.args.join(" ").endsWith("test/agent-plugin-bundle.test.ts"),
		),
	);
});

test("the plugin bundle test file rides the changed-test selection instead of a second lane", () => {
	const { checks } = plan(["apps/cli/test/agent-plugin-bundle.test.ts"], {
		staged: true,
	});
	const bundleLanes = checks.filter((check) =>
		check.args.join(" ").includes("agent-plugin-bundle"),
	);
	assert.equal(bundleLanes.length, 0);
	assert.equal(checks.filter(isSelectedTests).length, 1);
});

const isAntiSlopDriftTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") === "--test scripts/test/anti-slop-vendor.test.ts";

test("an edit to any vendored anti-slop copy selects its manifest drift test", () => {
	for (const file of [
		"tools/oxlint/anti-slop/rules/no-runtime-typeof.ts",
		"tools/oxlint/anti-slop/MANIFEST.sha256",
		".claude/skills/install-anti-slop/assets/anti-slop/index.ts",
		".agents/skills/install-anti-slop/assets/anti-slop/LICENSE",
		"scripts/test/anti-slop-vendor.test.ts",
	]) {
		assert.ok(plan([file]).checks.some(isAntiSlopDriftTest), file);
	}
});

test("unrelated changes do not select the anti-slop drift test", () => {
	for (const file of [
		"packages/internal/core/kernel/src/index.ts",
		".agents/skills/install-anti-slop/SKILL.md",
	]) {
		assert.ok(!plan([file]).checks.some(isAntiSlopDriftTest), file);
	}
});

const isBetterleaksMainScanTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") === "--test scripts/test/betterleaks-main-scan.test.ts";

test("a main-gate betterleaks hang-contract edit selects its regression test", () => {
	for (const file of [
		"scripts/ci/betterleaks-main-scan.mts",
		"scripts/test/betterleaks-main-scan.test.ts",
		".github/workflows/hobo-ci.yml",
	]) {
		assert.ok(plan([file]).checks.some(isBetterleaksMainScanTest), file);
	}
});

const isRunnerSpendGuard = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.includes("scripts/test/runner-integrations-enabled.test.ts");

test("a routing policy or router edit selects the enabled-integration and prepaid-spend guard", () => {
	for (const file of [
		".hobo/ci.json",
		"scripts/ci/route-runner.mts",
		"scripts/ci/runner-routing.mts",
		"scripts/test/runner-integrations-enabled.test.ts",
	]) {
		assert.ok(plan([file]).checks.some(isRunnerSpendGuard), file);
	}
	assert.ok(
		!plan(["packages/internal/core/kernel/src/index.ts"]).checks.some(
			isRunnerSpendGuard,
		),
	);
});

test("unrelated changes do not select the betterleaks hang-contract test", () => {
	assert.ok(
		!plan(["packages/internal/core/kernel/src/index.ts"]).checks.some(
			isBetterleaksMainScanTest,
		),
	);
});

const isReadStdinTest = (check: { command: string; args: readonly string[] }) =>
	check.command === "node" &&
	check.args.join(" ") ===
		"--test scripts/test/read-stdin.test.ts scripts/test/job-scope.test.ts";

test("a changed-path stdin reader edit selects its regression tests", () => {
	for (const file of [
		"scripts/lib/read-stdin.mts",
		"scripts/test/read-stdin.test.ts",
		"scripts/test/job-scope.test.ts",
		"scripts/ci/job-scope.mts",
		"scripts/ci/state-machine-scope.mts",
		"scripts/ci/dependent-tests.mts",
		"scripts/ci/impact-classifier.mts",
	]) {
		assert.ok(plan([file]).checks.some(isReadStdinTest), file);
	}
});

const isStateMachineScopeTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") === "--test scripts/test/state-machine-scope.test.ts";

test("a state-machine relevance input selects the scope tests", () => {
	for (const file of [
		"scripts/ci/state-machine-scope.mts",
		"scripts/test/state-machine-scope.test.ts",
		"scripts/ci/job-scope.mts",
		"scripts/ci/affected-lanes.mts",
		"scripts/checks/state-machine.sh",
		".agents/skills/verify-cd-fanout/VERIFY.md",
	])
		assert.ok(plan([file]).checks.some(isStateMachineScopeTest), file);
	assert.ok(
		!plan(["docs/ci/performance.md"]).checks.some(isStateMachineScopeTest),
	);
});

test("unrelated changes do not select the stdin reader tests", () => {
	assert.ok(
		!plan(["packages/internal/core/kernel/src/index.ts"]).checks.some(
			isReadStdinTest,
		),
	);
});

const isTsAutocodeSurfaceTest = (check: {
	command: string;
	args: readonly string[];
}) =>
	check.command === "node" &&
	check.args.join(" ") ===
		"--test scripts/test/ts-autocode-consumer-surface.test.ts scripts/test/ts-autocode-grounding-drift.test.ts";

test("a ts-autocode pin bump or a workspace edit selects the consumer-surface test", () => {
	for (const file of [
		"external/ts-autocode",
		"pnpm-workspace.yaml",
		"tools/pins/siblings.json",
		"scripts/test/ts-autocode-consumer-surface.test.ts",
		"scripts/test/ts-autocode-grounding-drift.test.ts",
	]) {
		assert.ok(plan([file]).checks.some(isTsAutocodeSurfaceTest), file);
	}
});

test("Effect checker upgrades select diagnostics for both staged and PR changes", () => {
	for (const staged of [true, false]) {
		const checks = plan(["tools/effect-tsgo/package.json"], { staged }).checks;
		assert.deepEqual(
			checks
				.filter((check) => check.args[1] === "typecheck:effect")
				.map((check) => check.args),
			[
				[
					"run",
					"typecheck:effect",
					"--",
					staged ? "--staged" : "--base=origin/main",
				],
			],
		);
	}
});

test("a change to what the grounding drift test compiles granular.ts with selects it", () => {
	for (const file of [
		"packages/internal/runtime/core/src/json.ts",
		"packages/internal/runtime/core/src/training/types.ts",
		"packages/internal/runtime/core/tsconfig.json",
		"tsconfig.base.json",
	]) {
		assert.ok(
			plan([file], { importsTsAutocode: () => false }).checks.some(
				isTsAutocodeSurfaceTest,
			),
			file,
		);
	}
});

test("unrelated changes do not select the ts-autocode consumer-surface test", () => {
	for (const file of [
		"packages/internal/core/kernel/src/index.ts",
		"tools/pins/README.md",
	]) {
		assert.ok(!plan([file]).checks.some(isTsAutocodeSurfaceTest), file);
	}
});

test("a package source or test file that imports ts-autocode selects the consumer-surface test", () => {
	const importing = new Set([
		"packages/internal/core/codegen/src/text.ts",
		"packages/internal/runtime/core/test/define-grounding.test.ts",
	]);
	const importsTsAutocode = (file: string) => importing.has(file);
	for (const file of importing) {
		assert.ok(
			plan([file], { importsTsAutocode }).checks.some(isTsAutocodeSurfaceTest),
			file,
		);
	}
	assert.ok(
		!plan(["packages/internal/core/codegen/src/tree.ts"], {
			importsTsAutocode,
		}).checks.some(isTsAutocodeSurfaceTest),
	);
	// Only TypeScript under packages/ is read: the surface test scans nothing else.
	for (const file of [
		"apps/site/src/lib/x.ts",
		"packages/internal/core/commands/README.md",
	]) {
		assert.ok(
			!plan([file], { importsTsAutocode: () => true }).checks.some(
				isTsAutocodeSurfaceTest,
			),
			file,
		);
	}
});

test("a ts-autocode specifier in any quote, a template literal's included, names ts-autocode", () => {
	for (const text of [
		'import { discoverInSource } from "ts-autocode-training";',
		"const m = await import('ts-autocode-grounding');",
		"const m = await import(`ts-autocode-training`);",
		'export * from "ts-autocode-grounding/sub";',
	]) {
		assert.ok(namesTsAutocode(text), text);
	}
	for (const text of [
		'import x from "not-ts-autocode";',
		'import x from "ts-autocode-trainingX";',
		"// ts-autocode is a submodule",
	]) {
		assert.ok(!namesTsAutocode(text), text);
	}
});

test("by default the policy reads a changed package file for a ts-autocode import", () => {
	assert.ok(
		plan(["packages/internal/core/codegen/src/trainables.ts"]).checks.some(
			isTsAutocodeSurfaceTest,
		),
	);
	for (const file of [
		"packages/internal/core/kernel/src/index.ts",
		"packages/internal/core/codegen/src/no-such-file.ts",
	]) {
		assert.ok(!plan([file]).checks.some(isTsAutocodeSurfaceTest), file);
	}
});

test("gate script changes select the optimizexp drift lane", () => {
	const { checks } = plan(["scripts/checks/optimizexp.mts"]);
	assert.ok(checks.some(isOptimizexpLane));
});

test("unrelated changes do not select the optimizexp drift lane", () => {
	const { checks } = plan(["packages/internal/core/kernel/src/index.ts"]);
	assert.ok(!checks.some(isOptimizexpLane));
});

test("a change to anything that guards signed local runs runs those guards", () => {
	const guardTests = [
		"scripts/test/attestation.test.ts",
		"scripts/test/verify-attestation.test.ts",
		"scripts/test/attested-jobs.test.ts",
		"scripts/test/merge-group-gate.test.ts",
		"scripts/test/lint-actions-runner.test.ts",
		"scripts/test/github-pr-target.test.ts",
		"scripts/test/github-status-permission.test.ts",
		"scripts/test/github-merge-group.test.ts",
		"scripts/test/local-merge-group.test.ts",
	];
	const runsGuards = (checks: Check[]) => {
		const tests = checks.find(
			(check) =>
				check.command === "node" &&
				check.args.includes("scripts/test/attestation.test.ts"),
		);
		return {
			tests: guardTests.every((file) => tests?.args.includes(file) === true),
			nodeTest: tests?.args[0] === "--test",
			actionsLint: checks.some(
				(check) =>
					check.command === "pnpm" &&
					check.args.join(" ") === "run actions:lint",
			),
		};
	};
	// Each of these alone, with nothing else changed: a key-only change, a
	// workflow-only change, the verifier, the description, the lint.
	for (const file of [
		".github/workflows/hobo-ci.yml",
		".github/workflows/release-hobo.yml",
		".github/actions/route-runner/action.yml",
		".github/actions/route-runner/anything-new.sh",
		"scripts/ci/attested-jobs.json",
		"scripts/ci/attestation.mts",
		"scripts/ci/verify-attestation.mts",
		"scripts/checks/lint-actions.ts",
		".hobo/ci-attestors.json",
		"scripts/ci/local-attest.mts",
		"scripts/ci/github-target.mts",
		"scripts/ci/github-pr-target.mts",
		"scripts/ci/github-status-permission.mts",
		"scripts/ci/github-merge-group.mts",
		"scripts/test/github-status-permission.test.ts",
		"scripts/test/github-merge-group.test.ts",
		"scripts/test/local-merge-group.test.ts",
		"scripts/test/merge-group-gate.test.ts",
	]) {
		for (const overrides of [
			{},
			{ staged: true },
			{ workspaceTestsCoveredExternally: true },
		])
			assert.deepEqual(
				runsGuards(plan([file], overrides).checks),
				{ tests: true, nodeTest: true, actionsLint: true },
				`${file} ${JSON.stringify(overrides)}`,
			);
	}
	// And not for a change that touches none of it.
	for (const file of [
		"docs/reference/glossary.md",
		"packages/internal/core/kernel/src/index.ts",
		".github/workflows/pricing-ci.yml",
		".hobo/ci.json",
		"scripts/ci/affected-lanes.mts",
	])
		assert.deepEqual(
			runsGuards(plan([file]).checks),
			{ tests: false, nodeTest: false, actionsLint: false },
			file,
		);
});

const isEffectTypecheck = (check: Check) =>
	check.command === "pnpm" &&
	check.args[0] === "run" &&
	check.args[1] === "typecheck:effect";

const isDomainBoundaries = (check: Check) =>
	check.command === "pnpm" &&
	check.args[0] === "run" &&
	check.args[1] === "lint:domain-boundaries";

test("Effect diagnostics follow workspace dependencies and root configs", () => {
	assert.ok(
		!plan([
			"packages/internal/economics/backend-routing/src/index.ts",
		]).checks.some(isEffectTypecheck),
	);
	for (const file of [
		"packages/internal/providers/iac/alchemy/src/domain/backend-routing/Routing.model.ts",
		"packages/internal/providers/identity/better-auth/test/alchemy-config.test.ts",
		"packages/internal/providers/runtime/effect-cluster/package.json",
		"tsconfig.base.json",
		"tsconfig.json",
	]) {
		assert.ok(
			plan([file]).checks.some(isEffectTypecheck),
			`typecheck:effect for ${file}`,
		);
	}
	for (const file of [
		"packages/internal/providers/iac/alchemy/src/domain/backend-routing/model.ts",
		"packages/internal/providers/iac/alchemy/test/backend-routing-domain.test.ts",
		"packages/internal/providers/ci/gh-actions/test/gh-relay-domain.test.ts",
		"scripts/test/domain-boundaries.test.ts",
	]) {
		const { checks } = plan([file]);
		assert.ok(
			checks.some(isDomainBoundaries),
			`lint:domain-boundaries for ${file}`,
		);
		assert.ok(
			checks.some((check) =>
				check.args.includes("scripts/test/domain-boundaries.test.ts"),
			),
			`domain boundary tests for ${file}`,
		);
	}
});

test("oracle laws and the sources they cover select lint:oracles in CI", () => {
	const selectsOracleLint = (file: string) =>
		selectRelevantChecks({
			files: [file],
			base: "origin/main",
			promotion: true,
		}).checks.some((check) => check.args.join(" ") === "run lint:oracles");
	for (const file of [
		"packages/internal/economics/dispatcher/src/quoted-dispatch.ts",
		"packages/internal/ci/core/test/routing.oracle.test.ts",
		"eslint.oracle.config.mjs",
	])
		assert.ok(selectsOracleLint(file), file);
	assert.ok(
		!selectsOracleLint("packages/internal/economics/pricing/src/index.ts"),
	);
});

test("every file that can start a root check selects standards:check in CI", () => {
	for (const file of [
		"package.json",
		"turbo.json",
		"mise.toml",
		".mise/tasks/fabric.toml",
		".github/workflows/verification.yml",
		"scripts/ci/lanes/deep-tests.sh",
	])
		assert.ok(
			selectRelevantChecks({
				files: [file],
				base: "origin/main",
				promotion: true,
			}).checks.some(({ args }) => args[1] === "standards:check"),
			file,
		);
});

const isPackageBoundaries = (check: Check) =>
	check.command === "pnpm" &&
	check.args[0] === "run" &&
	check.args[1] === "lint:boundaries";

test("workspace imports, manifests and the boundary checker select lint:boundaries", () => {
	for (const file of [
		"packages/internal/providers/runtime/rivet/package.json",
		"packages/internal/providers/runtime/rivet/test/bindle-topic-runtime.test.ts",
		"apps/cli/src/index.ts",
		"tools/repo-root/src/index.mts",
		"scripts/checks/package-boundaries.mts",
		"scripts/lib/package-boundaries-scan.mts",
	]) {
		assert.ok(
			plan([file], { staged: true }).checks.some(isPackageBoundaries),
			`lint:boundaries for ${file}`,
		);
	}
	for (const file of [
		"docs/index.md",
		"packages/internal/core/kernel/README.md",
	]) {
		assert.ok(
			!plan([file], { staged: true }).checks.some(isPackageBoundaries),
			`no lint:boundaries for ${file}`,
		);
	}
});

const isTestWorkspaceDeps = (check: Check) =>
	check.command === "pnpm" &&
	check.args[0] === "run" &&
	check.args[1] === "lint:test-deps";

test("the files of #6281 select lint:test-deps, which owner-service.test.ts failed", () => {
	const files = [
		"apps/cli/platform/owner-host/README.md",
		"apps/cli/src/ci-relay-deploy.ts",
		"apps/cli/src/ci-relay-preflight.ts",
		"apps/cli/src/mcp-serve.ts",
		"apps/cli/src/owner-device-delivery.ts",
		"apps/cli/src/owner-device-operations.ts",
		"apps/cli/src/owner-host.ts",
		"apps/cli/src/owner-service.ts",
		"apps/cli/src/owner-store-session.ts",
		"apps/cli/test/ci-relay-prebuilt.test.ts",
		"apps/cli/test/owner-host-resume.test.ts",
		"apps/cli/test/owner-service.test.ts",
		"apps/cli/test/owner-store-session.test.ts",
	];
	assert.ok(plan(files).checks.some(isTestWorkspaceDeps));
	assert.ok(plan(files, { staged: true }).checks.some(isTestWorkspaceDeps));
});

test("test sources, manifests, the reach registry and the checker select lint:test-deps", () => {
	for (const file of [
		"apps/cli/test/owner-service.test.ts",
		"apps/cli/test/support/relay-project.ts",
		"packages/internal/runtime/core/test/websocket-wit-component.test.ts",
		"tools/provider-conformance/test/chaos-conformance.test.ts",
		"examples/hello-bindle/test/hello.test.ts",
		"packages/internal/core/kernel/vitest.config.ts",
		"apps/cli/package.json",
		"apps/cli/src/owner-device-operations.ts",
		"apps/cli/turbo.json",
		"apps/cli/tsconfig.build.json",
		"pnpm-workspace.yaml",
		"turbo.json",
		"tsconfig.json",
		"external/ts-autocode",
		"scripts/checks/test-deps-runtime-reaches.json",
		"scripts/checks/test-workspace-deps.mts",
		"scripts/checks/test-workspace-deps-cached.mts",
		"scripts/lib/test-runtime-reaches.mts",
		"scripts/lib/test-import-specifiers.mts",
	]) {
		assert.ok(
			plan([file], { staged: true }).checks.some(isTestWorkspaceDeps),
			`lint:test-deps for ${file}`,
		);
	}
	for (const file of [
		"docs/index.md",
		"apps/cli/README.md",
		"test/cli-docs.test.ts",
	]) {
		assert.ok(
			!plan([file], { staged: true }).checks.some(isTestWorkspaceDeps),
			`no lint:test-deps for ${file}`,
		);
	}
});

test("UI discovery manifest changes select the visual-token gate", () => {
	for (const file of [
		"packages/internal/ui/connect/package.json",
		"apps/mcp/package.json",
		"packages/internal/runtime/local/package.json",
		"examples/custom-ui/package.json",
		"apps/web/package.json",
	]) {
		const { checks } = plan([file], { staged: true });
		assert.ok(
			checks.some((check) => check.args.join(" ") === "run design:lint"),
			file,
		);
	}
});

test("leaves formatting and the plugin check to the CI lane that already ran them", () => {
	const files = ["scripts/ci/ci-lanes.mts", "apps/agent-plugin/src/index.ts"];
	const own = plan(files).checks;
	assert.ok(own.some(lintCheck));
	assert.ok(own.some((c) => c.args.join(" ") === "run agent-plugin:check"));
	const covered = plan(files, {
		formatCoveredExternally: true,
		pluginCheckCoveredExternally: true,
	}).checks;
	assert.ok(!covered.some(lintCheck));
	assert.ok(
		!covered.some((c) => c.args.join(" ") === "run agent-plugin:check"),
	);
});

const PR_6264_FILES = [
	"packages/internal/providers/ci/gh-actions/README.md",
	"packages/internal/providers/ci/gh-actions/src/isolated-worker/cli-docker-driver.ts",
	"packages/internal/providers/ci/gh-actions/src/isolated-worker/docker-process.ts",
	"packages/internal/providers/ci/gh-actions/test/cli-docker-driver.test.ts",
];

const scanVitest = "exec vitest run test/fixture-paths-at-root.test.ts";
const scanNode =
	"--test scripts/test/lint-scope.test.ts test/run-tests-node-test-exclusion.test.ts";

test("runs the repository-wide guard tests for #6264's package-only diff, which broke one unseen", () => {
	for (const promotion of [false, true]) {
		const commands = plan(PR_6264_FILES, {
			promotion,
			workspacePackageExists: () => true,
		}).checks.map((check) => check.args.join(" "));
		assert.ok(commands.includes("run test:root"), `promotion=${promotion}`);
		assert.ok(commands.includes(scanNode), `promotion=${promotion}`);
		assert.ok(!commands.includes(scanVitest), `promotion=${promotion}`);
	}
	const staged = plan(PR_6264_FILES, { staged: true }).checks.map((check) =>
		check.args.join(" "),
	);
	assert.ok(staged.includes(scanVitest));
	assert.ok(staged.includes(scanNode));
	assert.ok(!staged.includes("run test:root"));
});

test("leaves the vitest guard to test:root when root tests already run", () => {
	const commands = plan(["test/doc-links.test.ts"]).checks.map((check) =>
		check.args.join(" "),
	);
	assert.ok(commands.includes("run test:root"));
	assert.ok(!commands.includes(scanVitest));
	assert.ok(commands.includes(scanNode));
});

test("Git-quoted staged Pact additions keep their workspace tests and guard", () => {
	const { checks, workspaces } = plan(
		['"packages/internal/economics/broker/contracts/Caf\\303\\251.PACT.JSON"'],
		{ staged: true },
	);
	assert.ok(
		checks.some((check) => check.args.includes("architecture:guard:staged")),
	);
	assert.deepEqual(workspaces, ["packages/internal/economics/broker"]);
	assert.ok(checks.some(isSelectedTests));
});

const wholeRepoPlan = (files: string[], overrides = {}) =>
	plan(files, {
		promotion: true,
		workspaceTestsCoveredExternally: true,
		formatCoveredExternally: true,
		pluginCheckCoveredExternally: true,
		...overrides,
	}).checks.map(({ command, args }) => [command, ...args].join(" "));

const packageDirs = (...names: string[]) =>
	selectBuild(readWorkspace(process.cwd()), names, true).map(({ dir }) => dir);

const integration = integrationChecks(rootScripts(process.cwd()));

test("every check of the repo-wide gate runs for a change anywhere in the tree it reads", () => {
	assert.ok(integration.length > 0);
	const oneFilePerTopLevelEntry = new Map(
		execFileSync("git", ["ls-files"], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\n")
			.filter(Boolean)
			.map((file) => [file.split("/")[0], file]),
	);
	for (const file of oneFilePerTopLevelEntry.values()) {
		const commands = wholeRepoPlan([file]);
		for (const name of integration)
			for (const { reads, command, args } of WHOLE_REPO_CHECKS.get(name) ?? [])
				if (reads === "every file")
					assert.equal(
						commands.filter(
							(entry) =>
								entry === [command ?? "pnpm", ...args("origin/main")].join(" "),
						).length,
						1,
						`${name} for ${file}`,
					);
	}
});

test("checks that declare narrower inputs run for each of them and for nothing else", () => {
	const drift = "pnpm run codegen:check:affected";
	const features = "pnpm run test:behavior";
	const suites =
		"pnpm --filter=@hobo/bindles --filter=@hobo/stage-gate run test:schema";
	for (const file of [
		"packages/internal/identity/core/data-models/session_authorization.proto",
		"packages/internal/core/kernel/src/_generated/new_pb.ts",
		"packages/internal/core/kernel/package.json",
		...CODEGEN_SHARED_PATHS,
		...CODEGEN_VERSION_FILES,
	])
		assert.ok(wholeRepoPlan([file]).includes(drift), file);
	for (const dir of packageDirs("@hobo/example-cd-conformance-kit"))
		assert.ok(wholeRepoPlan([`${dir}/src/index.ts`]).includes(features), dir);
	for (const dir of packageDirs("@hobo/bindles", "@hobo/stage-gate"))
		assert.ok(wholeRepoPlan([`${dir}/src/index.ts`]).includes(suites), dir);
	const unrelated = wholeRepoPlan(["docs/index.md"]);
	assert.ok(!unrelated.includes(suites));
	assert.ok(!unrelated.includes(drift));
	assert.ok(!unrelated.includes(features));
});

test("the file that broke fleet:vocabulary on main selects it, which the staged selection alone does not", () => {
	const files = [
		"packages/internal/identity/core/data-models/session_authorization.proto",
	];
	const vocabulary = "pnpm run fleet:vocabulary";
	assert.ok(wholeRepoPlan(files).includes(vocabulary));
	assert.ok(!wholeRepoPlan(files, { staged: true }).includes(vocabulary));
});

test("a check without declared inputs, or missing from the CI repo-wide task, is refused", () => {
	const scripts = {
		"check:integration": "pnpm run konsistent && pnpm run check:planted",
	};
	assert.throws(
		() =>
			selectWholeRepoChecks({ files: ["README.md"], base: "main", scripts }),
		/check:planted: declare the files it reads/u,
	);
	assert.deepEqual(
		wholeRepoCheckFindings(scripts, "pnpm run check:planted").map(
			(finding) => finding.split(":")[0],
		),
		["check", "konsistent"],
	);
	assert.deepEqual(
		wholeRepoCheckFindings(
			{ "check:integration": "pnpm run konsistent" },
			'"pnpm run konsistent",',
		),
		[],
	);
});

test("whole-tree checks need no workspace beyond the plugin build's install", () => {
	for (const [name, parts] of WHOLE_REPO_CHECKS)
		for (const { reads, installWorkspaces, builds } of parts)
			if (reads === "every file")
				assert.deepEqual(
					[installWorkspaces, builds],
					[undefined, undefined],
					name,
				);
});

test("the formal proofs a change reaches run locally, and none run for a change no proof reads", () => {
	const proofChecks = (skills: "all" | readonly string[]) =>
		plan(["scripts/ci/github-allowance.mts"], {
			proofs: { needed: skills.length > 0, reason: "", skills },
		})
			.checks.map(({ args }) => args.join(" "))
			.filter((args) => args.includes("changed-proofs"));
	assert.deepEqual(proofChecks(["verify-a", "verify-b"]), [
		"scripts/checks/changed-proofs.mts verify-a verify-b",
	]);
	assert.deepEqual(proofChecks("all"), ["scripts/checks/changed-proofs.mts"]);
	assert.deepEqual(proofChecks([]), []);
});
