import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "..", "..");
const workflow = readFileSync(
	join(import.meta.dirname, "..", "..", ".github", "workflows", "hobo-ci.yml"),
	"utf8",
);

describe("main full gate workspace sharding", () => {
	it("checks out what the route script loads, and no longer the capacity module it once read", () => {
		// The route script stopped loading `fleet/capacity.ts` (finding 146);
		// `route-runner.test.ts` checks every routed workflow against what the
		// script loads today.
		const routeStart = workflow.indexOf("\n  route:\n");
		const runnerImage = workflow.indexOf("  ci-runner-image:", routeStart);
		assert.ok(routeStart > -1);
		const route = workflow.slice(routeStart, runnerImage);
		assert.match(route, /scripts\/ci\/route-runner\.mts/u);
		const trusted = route.indexOf("path: .ci-trusted");
		assert.ok(trusted > -1);
		assert.doesNotMatch(
			route.slice(0, trusted),
			/packages\/ci\/core\/src\/fleet-overflow\.ts/u,
		);
		assert.doesNotMatch(route, /packages\/ci\/core\/src\/fleet\/capacity\.ts/u);
	});

	it("plans shards in main-gate-plan and runs them outside the S0 job", () => {
		const planStart = workflow.indexOf("  main-gate-plan:");
		const mainStart = workflow.indexOf("  main-gate:", planStart);
		assert.ok(planStart > -1);
		assert.ok(mainStart > planStart);
		const plan = workflow.slice(planStart, mainStart);
		const main = workflow.slice(
			mainStart,
			workflow.indexOf("  main_workspace_tests:", mainStart),
		);
		assert.match(plan, /plan-main-workspace-shards\.mts/u);
		assert.match(plan, /needs: \[route, ci-runner-image\]/u);
		assert.doesNotMatch(plan, /pnpm-install\.mts/u);
		assert.match(plan, /HOBO_TURBO_INVOKER: mise/u);
		assert.match(plan, /install-toolchain: false/u);
		assert.match(plan, /main-gate-plan-\$\{\{ github\.sha \}\}/u);
		assert.match(main, /resolve-main-test-base\.mts/u);
		assert.match(main, /--external-workspace-tests/u);
		const verification = main.slice(
			main.indexOf("      - name: Verify agent plugin attestation"),
			main.indexOf("      - name: S0 gate set"),
		);
		assert.match(
			verification,
			/run: pnpm run agent-plugin:build && pnpm run agent-plugin:check -- --verify-attestation/u,
		);
		assert.match(verification, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/u);
		assert.doesNotMatch(main, /name: Workspace tests/u);
		assert.doesNotMatch(main, /Plan main workspace test shards/u);
	});

	it("shards workspace tests across the runners the plan job chose", () => {
		const shardStart = workflow.indexOf("  main_workspace_tests:");
		const finishStart = workflow.indexOf("  main_gate_finish:", shardStart);
		assert.ok(shardStart > -1);
		assert.ok(finishStart > shardStart);
		const block = workflow.slice(shardStart, finishStart);
		assert.match(block, /Main workspace test shard \$\{\{ matrix\.shard \}\}/u);
		assert.match(block, /needs\.main-gate-plan\.outputs\.shards/u);
		assert.match(block, /needs: \[route, ci-runner-image, main-gate-plan\]/u);
		assert.match(block, /--shard="\$SHARD\/\$SHARD_TOTAL"/u);
	});

	it("finishes after the gate, the plan (with its secret scan) and the shards", () => {
		const finishStart = workflow.indexOf("  main_gate_finish:");
		const artifact = workflow.indexOf("  data-live:", finishStart);
		const finish = workflow.slice(finishStart, artifact);
		assert.match(
			finish,
			/needs: \[route, main-gate, main-gate-plan, main_workspace_tests\]/u,
		);
		const planStart = workflow.indexOf("  main-gate-plan:");
		const plan = workflow.slice(
			planStart,
			workflow.indexOf("  main-gate:", planStart),
		);
		assert.match(plan, /betterleaks-main-scan\.mts --background/u);
		assert.match(plan, /betterleaks-main-scan\.mts --wait/u);
	});

	it("skips the gate and plans no shards when the merge queue passed the tree", () => {
		const gateStart = workflow.indexOf("  main-gate:");
		const gate = workflow.slice(
			gateStart,
			workflow.indexOf("  main_workspace_tests:", gateStart),
		);
		assert.match(
			gate,
			/!cancelled\(\) && needs\.route\.result == 'success' && needs\.agent-plugin-provenance\.result == 'success' &&\s+github\.ref == 'refs\/heads\/main' &&\s+needs\.route\.outputs\.merge-queue-green != 'true' && \(/u,
		);
		const planStart = workflow.indexOf("  main-gate-plan:");
		const plan = workflow.slice(planStart, gateStart);
		assert.match(
			plan,
			/MAIN_REUSE_MERGE_QUEUE: \$\{\{ needs\.route\.outputs\.merge-queue-green \}\}/u,
		);
		// The plan job itself never skips on reuse: it holds the secret scan.
		assert.doesNotMatch(
			plan.slice(0, plan.indexOf("    steps:")),
			/merge-queue-green/u,
		);
		const route = workflow.slice(
			workflow.indexOf("  route:"),
			workflow.indexOf("  ci-runner-image:"),
		);
		assert.match(route, /scripts\/ci\/merge-queue-reuse\.mts/u);
		// Whether to reuse is committed runnerRouting.mainGate.reuseMergeQueue,
		// which the script reads from the route job's checkout: no variable.
		assert.match(route, /\.hobo\/ci\.json/u);
		assert.doesNotMatch(
			route,
			/reuse-merge-queue|HOBO_CI_MAIN_REUSE_MERGE_QUEUE/u,
		);
	});

	it("skips workspace shard jobs when the plan emits no shards", () => {
		const shardStart = workflow.indexOf("  main_workspace_tests:");
		const finishStart = workflow.indexOf("  main_gate_finish:", shardStart);
		const block = workflow.slice(shardStart, finishStart);
		assert.match(block, /needs\.main-gate-plan\.outputs\.shards != '\[\]'/u);
		assert.match(block, /needs\.main-gate-plan\.outputs\.shards != ''/u);
	});

	it("shards use the plan job's own route", () => {
		// The plan job and the full gate follow the route job; the shards
		// follow the plan job's second ask, then the run's route.
		for (const name of ["main-gate-plan", "main-gate"])
			assert.equal(runsOn(job(name)), ROUTED, name);
		assert.equal(runsOn(job("main_workspace_tests")), SHARD);
		// The finish job only adds up the other jobs' results, so like the two
		// required gates it never asks the fleet for a runner (finding 154).
		assert.equal(runsOn(job("main_gate_finish")), "ubuntu-24.04");
		assert.match(job("main_gate_finish"), /^ {4}permissions: \{\}$/mu);
		assert.doesNotMatch(job("main_gate_finish"), /^\s+(- )?uses: /mu);
		assert.match(
			job("main-gate-plan"),
			/^ {6}shard_runner: \$\{\{ steps\.reroute\.outputs\.shard_runner \|\| needs\.route\.outputs\.shard_runner \}\}$/mu,
		);
		assert.match(
			job("main-gate"),
			/^ {4}needs: \[route, ci-runner-image, agent-plugin-provenance\]$/mu,
		);
	});

	it("the re-ask runs after the full checkout and falls back to the run's route", () => {
		const plan = job("main-gate-plan");
		assert.match(
			plan,
			/^ {4}permissions:\n {6}actions: read\n {6}contents: read$/mu,
		);
		const steps = plan.slice(plan.indexOf("    steps:"));
		const full = steps.indexOf("          fetch-depth: 0");
		const reroute = steps.indexOf("        id: reroute");
		assert.ok(
			full > -1 && reroute > full,
			"reroute must follow the full checkout",
		);
		const step = steps.slice(
			steps.lastIndexOf("      - ", reroute),
			steps.indexOf("\n      - ", reroute),
		);
		assert.match(step, /if: needs\.route\.outputs\.tier == 'fleet'/u);
		assert.match(step, /uses: \$\/\.github\/actions\/route-runner/u);
		assert.match(step, /token: \$\{\{ github\.token \}\}/u);
		for (const input of [
			"route: ${{ inputs.route || 'auto' }}",
			'attest: "false"',
		])
			assert.ok(step.includes(input), input);
		// Routing settings are committed policy and the routing slip, never inputs.
		assert.doesNotMatch(
			step,
			/vars\.|local-runner|trunk-runner|max-wait|max-queued/u,
		);
		// A second ask that cannot decide outputs no runner (the action's
		// fallback, route-runner.test.ts), so the run's route stands; a skipped
		// or failed plan job leaves the shards on the run's route, then GitHub-hosted.
		assert.ok(
			SHARD.includes(
				"needs.main-gate-plan.outputs.shard_runner || needs.route.outputs.shard_runner",
			),
		);
	});

	it("keeps the deps image off a main run the route sent away from the fleet", () => {
		const deps = JSON.parse(
			readFileSync(join(root, "scripts/ci/lanes/ci-deps-image.json"), "utf8"),
		);
		assert.deepEqual(deps.events, ["pull_request"]);
		for (const event of ["push", "schedule", "workflow_dispatch"]) {
			const scope = spawnSync(
				"bash",
				["scripts/ci/lanes/ci-deps-image.scope.sh"],
				{ cwd: root, env: { ...process.env, EVENT_NAME: event, CI_BASE: "" } },
			);
			assert.equal(scope.status, 78, event);
		}
		assert.match(
			job("route"),
			/- name: Plan the lanes\n {8}id: plan\n {8}if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group' \|\| github\.event_name == 'workflow_dispatch'\n/u,
		);
		for (const id of ["lanes", "lanes-privileged"])
			assert.match(
				job(id),
				/^ {4}if: \$\{\{ !cancelled\(\) && needs\.route\.result == 'success' && needs\.route\.outputs\.lanes-any(?:-privileged)? == 'true' \}\}$/mu,
				id,
			);
		const plan = job("main-gate-plan");
		const check = plan.slice(
			plan.indexOf("      - name: Check current local deps image"),
			plan.indexOf("      - name: Login to GHCR for read-only cache"),
		);
		assert.match(check, /"\$\{HOBO_CI_PNPM_STORE_MOUNTED:-\}" != "1"/u);
		assert.match(check, /echo "current=true" >> "\$GITHUB_OUTPUT"/u);
		for (const name of [
			"Login to GHCR for read-only cache",
			"Resolve local or GHCR deps image",
			"Verify deps image under job mount",
			"Promote verified deps image",
		]) {
			const step = plan.slice(plan.indexOf(`      - name: ${name}`));
			assert.match(
				step.slice(0, step.indexOf("\n      - name:", 1)),
				/if: steps\.deps-current\.outputs\.current != 'true'/u,
				name,
			);
		}
		assert.doesNotMatch(job("main_workspace_tests"), /ci-deps-image/u);
		assert.match(
			job("main_workspace_tests"),
			/^ {4}needs: \[route, ci-runner-image, main-gate-plan\]$/mu,
		);
	});

	it("can be pinned from a dispatch, which reaches the route script as an argument", () => {
		assert.match(
			workflow,
			/^ {2}workflow_dispatch:\n {4}inputs:\n {6}route:\n/mu,
		);
		const route = job("route");
		assert.ok(
			route.indexOf("      - id: route\n") > route.indexOf("path: .ci-trusted"),
		);
		assert.doesNotMatch(route, /id: trusted-route/u);
		assert.doesNotMatch(route, /merge_group=fleet/u);
		assert.ok(route.includes("route: ${{ inputs.route || 'auto' }}"));
		assert.doesNotMatch(workflow, /vars\.HOBO_CI_/u);
	});
});

const ROUTED = "${{ needs.route.outputs.runner }}";
const SHARD =
	"${{ needs.main-gate-plan.outputs.shard_runner || needs.route.outputs.shard_runner }}";

/** One job's block of the workflow, up to the next job. */
function job(name: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start > -1, name);
	const next = lines.findIndex(
		(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/u.test(line),
	);
	return lines.slice(start, next === -1 ? undefined : next).join("\n");
}

function runsOn(block: string): string | undefined {
	return /^ {4}runs-on: (.*)$/mu.exec(block)?.[1];
}
