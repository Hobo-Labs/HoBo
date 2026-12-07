import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import {
	gateRelayIf,
	gateRelayRunsOn,
	lintActionsRepository,
	relayIf,
	relayRunsOn,
} from "../scripts/checks/lint-actions.ts";

const template = await readFile(
	new URL(
		"../packages/providers/ci/gh-actions/templates/hobo-ci-smoke.yml",
		import.meta.url,
	),
	"utf8",
);
const enabled = "hobo-ci-acceptance.yml";
const acceptanceRunsOn =
	'${{ contains(fromJSON(\'["push","workflow_dispatch","merge_group","workflow_run"]\'), github.event_name) && \'hobo-trunk\' || \'hobo\' }}';
const acceptance = await readFile(
	new URL(`../.github/workflows/${enabled}`, import.meta.url),
	"utf8",
);

async function fixture(
	workflows: Record<string, string> = {},
	disabled: Record<string, string> = {},
) {
	const root = await mkdtemp(join(tmpdir(), "hobo-actions-policy-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, ".github/workflows"), { recursive: true });
	for (const [name, text] of Object.entries(workflows))
		await writeFile(join(root, ".github/workflows", name), text);
	if (Object.keys(disabled).length > 0) {
		await mkdir(join(root, ".github/workflows-disabled"), {
			recursive: true,
		});
		for (const [name, text] of Object.entries(disabled))
			await writeFile(join(root, ".github/workflows-disabled", name), text);
	}
	return root;
}
async function lint(root: string) {
	const previous = process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY;
	process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = "1";
	try {
		const result = await lintActionsRepository(root);
		return {
			status: result.exitCode,
			stdout: result.stdout,
			stderr: result.stderr,
		};
	} finally {
		if (previous === undefined)
			delete process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY;
		else process.env.HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY = previous;
	}
}

test("trunk gates run the CI fabric contract while the standalone guard is PR-only", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	const lines = workflow.split("\n");
	const jobText = (job: string) => {
		const start = lines.indexOf(`  ${job}:`);
		assert.notEqual(start, -1, `${job} exists`);
		const end = lines.findIndex(
			(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/u.test(line),
		);
		return lines.slice(start, end === -1 ? lines.length : end).join("\n");
	};

	for (const job of ["main-gate", "pr_gate_validation"]) {
		const text = jobText(job);
		assert.match(
			text,
			/- name: CI runner image contract \(manifest\)\n(?:[ \t]+if: [^\n]+\n)?[ \t]+run: node --import tsx --test scripts\/test\/ci-runner-image-contract\.test\.ts/u,
			`${job} runs the runner image contract`,
		);
		assert.match(
			text,
			/- name: Assert CI fabric contract\n(?:[ \t]+if: [^\n]+\n)?[ \t]+run: node --import tsx tools\/ci-guard\/bin\/assert-ci-contract\.ts/u,
			`${job} asserts the CI fabric contract`,
		);
	}
	assert.match(
		jobText("pr_gate_validation"),
		/- name: CI runner image contract \(manifest\)\n[ \t]+if: github\.event_name == 'merge_group'/u,
	);
	assert.match(
		jobText("pr_gate_validation"),
		/- name: Assert CI fabric contract\n[ \t]+if: github\.event_name == 'merge_group'/u,
	);
	// Pull requests only, and skipped there only for a signed local run the
	// route job verified as covering this job by id.
	assert.ok(
		jobText("ci-guard")
			.split("\n")
			.includes(
				"    if: ${{ !cancelled() && needs.relay-ci-guard.result == 'success' }}",
			),
	);
	assert.ok(
		jobText("relay-ci-guard")
			.split("\n")
			.includes(
				"    if: ${{ !cancelled() && (needs.route.result == 'success' || needs.route.result == 'failure') && github.event_name == 'pull_request' && !(needs.route.result == 'success' && needs.route.outputs.attested == 'true' && contains(needs.route.outputs.attested-jobs, '\"ci-guard\"')) }}",
			),
	);
});

function fabricJobBlock(workflow: string, job: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${job}:`);
	assert.notEqual(start, -1, `missing job ${job}`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/u.test(line));
	return lines
		.slice(start, end < 0 ? lines.length : start + 1 + end)
		.join("\n");
}

function hostedPlaywrightPreflightWithInputs(withBlock: string): boolean {
	return (
		/browser:\s*"true"/u.test(withBlock) &&
		/save-playwright-cache:\s*"true"/u.test(withBlock)
	);
}

function assertFabricShardHostedPlaywrightPreflight(
	workflow: string,
	job: string,
): void {
	const block = fabricJobBlock(workflow, job);
	const match = block.match(
		/- uses: \$\/\.github\/actions\/ci-runner-preflight\n {8}with:\n((?: {10}[^\n]+\n)+)/u,
	);
	assert.ok(
		match?.[1] && hostedPlaywrightPreflightWithInputs(match[1]),
		`${job} must run ci-runner-preflight with browser: "true" and save its Playwright cache`,
	);
}

test("Fabric workspace tests use a pinned Chromium or install one", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	const preflight = await readFile(
		new URL(
			"../.github/actions/ci-runner-preflight/action.yml",
			import.meta.url,
		),
		"utf8",
	);
	assert.doesNotMatch(workflow, /Decide Playwright install/u);
	assert.doesNotMatch(workflow, /job-needs-playwright-browser\.mts/u);
	for (const job of ["workspace_tests", "main_workspace_tests"])
		assertFabricShardHostedPlaywrightPreflight(workflow, job);
	assert.match(
		preflight,
		/Save Playwright headless shell \(fallback\)[\s\S]*inputs\.save-playwright-cache == 'true'/u,
	);
	assert.match(preflight, /Restore Playwright headless shell \(fallback\)/);
	assert.match(
		preflight,
		/actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/,
	);
	assert.match(
		preflight,
		/actions\/cache\/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/,
	);
	assert.match(
		preflight,
		/playwright-chromium-headless-shell-\$\{\{ hashFiles\('pnpm-lock.yaml', 'scripts\/lib\/ci-runner-contract\.mts', 'scripts\/lib\/playwright-headless-shell-install\.mts', 'scripts\/lib\/playwright-headless-shell-archive\.mts', 'scripts\/ci\/install-hosted-playwright-browser\.mts'\) \}\}/,
	);
	assert.doesNotMatch(
		preflight,
		/restore-keys:[\s\S]*playwright-chromium-headless-shell-\$\{\{ runner\.arch \}\}-/u,
	);
	assert.match(
		preflight,
		/Install Playwright headless shell \(fallback\)\n\s+if: inputs\.browser == 'true' && steps\.playwright_browser_select\.outputs\.install == 'true'/u,
	);
	assert.match(preflight, /scripts\/ci\/select-playwright-browser\.mts/u);
	assert.match(preflight, /install-hosted-playwright-browser\.mts/);
	assert.doesNotMatch(preflight, /PLAYWRIGHT_BROWSERS_PATH=\/opt\/pw-browsers/);
});

test("Fabric workspace Playwright preflight guard rejects missing browser or preflight step", async () => {
	const workflow = await readFile(
		new URL("../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	);
	for (const job of ["workspace_tests", "main_workspace_tests"]) {
		const block = fabricJobBlock(workflow, job);
		const browserOff = workflow.replace(
			block,
			block.replace('browser: "true"', 'browser: "false"'),
		);
		assert.throws(
			() => assertFabricShardHostedPlaywrightPreflight(browserOff, job),
			/ci-runner-preflight with browser: "true"/u,
		);
		const stepRemoved = workflow.replace(
			block,
			block.replace(
				/ {6}- uses: \$\/\.github\/actions\/ci-runner-preflight\n {8}with:\n {10}browser: "true"\n {10}save-playwright-cache: "true"\n/,
				"",
			),
		);
		assert.throws(
			() => assertFabricShardHostedPlaywrightPreflight(stepRemoved, job),
			/ci-runner-preflight/u,
		);
	}
});

test("workflow conditions never read the secrets context", async () => {
	const directory = new URL("../.github/workflows/", import.meta.url);
	const files = (await readdir(directory)).filter((name) =>
		/\.ya?ml$/u.test(name),
	);
	assert.ok(files.length > 0);
	for (const name of files) {
		const lines = (await readFile(new URL(name, directory), "utf8")).split(
			"\n",
		);
		for (const [index, line] of lines.entries()) {
			const match = /^(\s*)if:\s*(.*)$/u.exec(line);
			if (!match) continue;
			const indent = match[1]?.length ?? 0;
			const condition = [match[2] ?? ""];
			if (/^[>|][+-]?$/u.test(condition[0] ?? "")) {
				for (let next = index + 1; next < lines.length; next += 1) {
					const continuation = lines[next] ?? "";
					const leading = /^\s*/u.exec(continuation)?.[0].length ?? 0;
					if (continuation.trim() && leading <= indent) break;
					condition.push(continuation.trim());
				}
			}
			assert.doesNotMatch(
				condition.join(" "),
				/\bsecrets\./u,
				`${name}:${index + 1}`,
			);
		}
	}
});

test("only the reviewed manual HoBo acceptance recipe is enabled", async () => {
	assert.equal(
		acceptance,
		template,
		"the installable smoke template matches HoBo's actual acceptance job",
	);
	const result = await lint(await fixture({ [enabled]: acceptance }));
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /1 enabled workflow/);
});
const pullRequestTrigger = `  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]
`;
const relayUses =
	"relayrunner/actions/.github/workflows/relay.yml@705d718b517db4734bc71c91dfde2d52f55d6a52";
function relayed(
	id: string,
	condition: string,
	steps: string,
	request = "os: linux",
): string {
	const relay = `relay-${id}`;
	return `  ${relay}:
    if: ${condition}
    permissions: {}
    uses: ${relayUses}
    with:
      ${request}
  ${id}:
    needs: [${relay}]
    if: ${relayIf(relay)}
    runs-on: ${relayRunsOn(relay)}
    steps:
${steps}`;
}
const routeWithDraftGate = relayed(
	"route",
	"${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}",
	`      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - id: route
        uses: ./.github/actions/route-runner
`,
);
test("authoritative CI workflows are an allowed enabled set", async () => {
	const minimalHoboCi = `name: HoBo CI Fabric
on:
  push:
    branches: [main]
${pullRequestTrigger}jobs:
${routeWithDraftGate}${relayed(
	"pr-lane",
	"${{ github.event_name != 'pull_request' || github.event.pull_request.draft == false }}",
	`      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          clean: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1
        with:
          node-version: "24"
`,
)}`;
	const result = await lint(
		await fixture({
			[enabled]: acceptance,
			"hobo-ci.yml": minimalHoboCi,
		}),
	);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /2 enabled workflow/);
});
test("repo-local composite actions require a prior pinned actions/checkout step", async () => {
	const disabledBad = `name: x
on:
  workflow_dispatch:
jobs:
  job:
    if: \${{ false }}
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/ci-runner-preflight
`;
	const hoboCheckoutOnly = `name: x
on:
  workflow_dispatch:
jobs:
  job:
    if: \${{ false }}
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/hobo-checkout
`;
	const disabledGood = `name: x
on:
  workflow_dispatch:
jobs:
  job:
    if: \${{ false }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          sparse-checkout: .github/actions
      - uses: ./.github/actions/ci-runner-preflight
`;
	const badResult = await lint(
		await fixture({}, { "local-action-guard.yml": disabledBad }),
	);
	assert.equal(badResult.status, 1);
	assert.match(
		badResult.stderr,
		/repo-local action \.\/\.github\/actions\/ci-runner-preflight must follow a pinned actions\/checkout step/,
	);
	assert.equal(
		(
			await lint(
				await fixture({}, { "local-action-guard.yml": hoboCheckoutOnly }),
			)
		).status,
		0,
	);
	assert.equal(
		(await lint(await fixture({}, { "local-action-guard.yml": disabledGood })))
			.status,
		0,
	);
});

test("every CI and release job runs on the runner its own pinned relay chose", async () => {
	for (const file of [
		"hobo-ci.yml",
		"examples-e2e.yml",
		"dev-env-smoke.yml",
		"release-hobo.yml",
		"release-hobo-pr.yml",
		"pricing-ci.yml",
		"release-pricing.yml",
	]) {
		const text = await readFile(
			new URL(`../.github/workflows/${file}`, import.meta.url),
			"utf8",
		);
		const lines = text.split("\n");
		const jobsIndex = lines.indexOf("jobs:");
		assert.notEqual(jobsIndex, -1, file);
		const starts = lines
			.map((line, index) => ({ line, index }))
			.filter(
				({ line, index }) =>
					index > jobsIndex && /^ {2}[A-Za-z0-9_-]+:$/.test(line),
			)
			.map(({ index }) => index);
		const ids = starts.map((start) => (lines[start] ?? "").trim().slice(0, -1));
		const blocks = new Map(
			starts.map((start, position) => [
				ids[position] ?? "",
				lines.slice(start, starts[position + 1] ?? lines.length).join("\n"),
			]),
		);
		assert.ok(blocks.size > 0, file);
		for (const [id, block] of blocks) {
			const at = `${file}:${id}`;
			if (id.startsWith("relay-")) {
				assert.ok(blocks.has(id.slice("relay-".length)), `${at} routes no job`);
				assert.match(
					block,
					/^ {4}uses: relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}$/m,
					at,
				);
				assert.match(block, /^ {4}permissions: \{\}$/m, at);
				assert.match(
					block,
					/^ {4}with:\n {6}(?:os: linux|github: ubuntu-latest)\n?$/m,
					at,
				);
				assert.doesNotMatch(block, /^ {4}runs-on:/m, at);
				continue;
			}
			const relay = `relay-${id}`;
			assert.ok(blocks.has(relay), `${at} has no relay`);
			const gate = /^ {4}if: .*\balways\(\)/m.test(blocks.get(relay) ?? "");
			const header = block.split("\n");
			assert.ok(
				header.includes(
					`    runs-on: ${gate ? gateRelayRunsOn(relay) : relayRunsOn(relay)}`,
				),
				at,
			);
			assert.ok(
				header.includes(
					`    if: ${gate ? gateRelayIf(relay) : relayIf(relay)}`,
				),
				at,
			);
			assert.match(
				block,
				new RegExp(`^ {4}needs: \\[${relay}[,\\]]`, "m"),
				`${at} must need its relay first`,
			);
		}
	}
});
test("a checkout without enabled workflows still passes", async () => {
	assert.equal((await lint(await fixture())).status, 0);
});
test("every other recognized workflow filename remains forbidden", async () => {
	for (const name of ["ci.yml", "hobo-ci-acceptance.yaml", "CI.YML"]) {
		const result = await lint(
			await fixture({ [enabled]: acceptance, [name]: acceptance }),
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /approved CI fabric set/);
	}
});
for (const [name, original, changed] of [
	[
		"hosted runner fallback",
		`runs-on: ${acceptanceRunsOn}`,
		"runs-on: ubuntu-latest",
	],
	[
		"dynamic runner override",
		`runs-on: ${acceptanceRunsOn}`,
		"runs-on: ${{ vars.RUNNER }}",
	],
	["automatic events", "  workflow_dispatch:", "  push:"],
	[
		"extra automatic event",
		"  workflow_dispatch:",
		"  workflow_dispatch:\n  pull_request:",
	],
	["write permissions", "  contents: read", "  contents: write"],
	[
		"OIDC permission",
		"  contents: read",
		"  contents: read\n  id-token: write",
	],
	[
		"disabled job",
		`    runs-on: ${acceptanceRunsOn}`,
		"    if: ${{ false }}\n    runs-on: hobo",
	],
	["unbounded timeout", "    timeout-minutes: 10\n", ""],
	[
		"floating action",
		"actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
		"actions/checkout@v4",
	],
	[
		"extra job",
		"jobs:\n",
		"jobs:\n  hosted:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
	],
] as const) {
	test(`the approved filename cannot enable ${name}`, async () => {
		assert.ok(acceptance.includes(original));
		const result = await lint(
			await fixture({ [enabled]: acceptance.replace(original, changed) }),
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /differs from its reviewed recipe/);
	});
}
test("the preserved CI job-disable policy remains enforced", async () => {
	const root = await fixture({ [enabled]: acceptance });
	await mkdir(join(root, ".github/workflows-disabled"));
	const path = join(root, ".github/workflows-disabled/ci.yml");
	await writeFile(
		path,
		"jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
	);
	assert.equal((await lint(root)).status, 1);
	await writeFile(
		path,
		"jobs:\n  build:\n    if: ${{ false }}\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
	);
	assert.equal((await lint(root)).status, 0);
});

test("the optional JIT smoke verifies runner identity without the full workflow steps", () => {
	assert.match(
		acceptance,
		/jit_only:\n\s+description:[^\n]+\n\s+required: false\n\s+type: boolean\n\s+default: false/,
	);
	assert.equal(
		(acceptance.match(/if: \$\{\{ !inputs\.jit_only \}\}/g) ?? []).length,
		4,
	);
	const match = acceptance.match(
		/ {6}- name: Verify HoBo JIT runner\n[\s\S]+? {8}run: \|\n([\s\S]+?) {6}- uses: actions\/checkout@/,
	);
	assert.ok(match?.[1]);
	const script = match[1]
		.split("\n")
		.map((line) => line.slice(10))
		.join("\n");
	const env = {
		PATH: process.env.PATH,
		RUNNER_NAME: "hobo-12345678-1234-4234-8234-123456789abc",
		RUNNER_ENVIRONMENT: "self-hosted",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_RUN_ID: "100",
		GITHUB_RUN_ATTEMPT: "1",
	};
	const run = (runnerEnvironment: string) =>
		spawnSync("bash", ["-c", script], {
			env: { ...env, RUNNER_ENVIRONMENT: runnerEnvironment },
			encoding: "utf8",
		});
	const success = run("self-hosted");
	assert.equal(success.status, 0, success.stderr);
	assert.match(success.stdout, /hobo-jit-smoke run=100 attempt=1 runner=hobo-/);
	assert.notEqual(run("github-hosted").status, 0);
});

async function smokeFixture() {
	const root = await fixture();
	const isolatedEnv = { PATH: process.env.PATH };
	for (const args of [
		["init", "--quiet"],
		[
			"-c",
			"user.name=HoBo Test",
			"-c",
			"user.email=test@example.test",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"smoke fixture",
		],
	]) {
		const result = spawnSync("git", args, {
			cwd: root,
			encoding: "utf8",
			env: isolatedEnv,
		});
		assert.equal(result.status, 0, result.stderr);
	}
	const revision = spawnSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		encoding: "utf8",
		env: isolatedEnv,
	});
	assert.equal(revision.status, 0, revision.stderr);
	const sha = revision.stdout.trim();
	const match = acceptance.match(
		/ {10}node --input-type=module <<'NODE'\n([\s\S]+?) {10}NODE/,
	);
	assert.ok(
		match,
		"the reviewed recipe contains its native Node evidence check",
	);
	const source = match[1];
	assert.ok(source);
	const script = source
		.split("\n")
		.map((line) => line.slice(10))
		.join("\n");
	const env = {
		...isolatedEnv,
		RUNNER_NAME: "hobo-12345678-1234-4234-8234-123456789abc",
		RUNNER_ENVIRONMENT: "self-hosted",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: "hobo/test",
		EXPECTED_REPOSITORY: "hobo/test",
		GITHUB_REF: "refs/heads/smoke",
		EXPECTED_REF: "refs/heads/smoke",
		GITHUB_SHA: sha,
		EXPECTED_SHA: sha,
		GITHUB_RUN_ID: "100",
		GITHUB_RUN_ATTEMPT: "1",
	};
	return { root, env, script, sha };
}

test("the smoke check records native identity and real checked-out revision without claiming routing attestation", async () => {
	const h = await smokeFixture();
	const result = spawnSync(process.execPath, ["--input-type=module"], {
		cwd: h.root,
		env: h.env,
		input: h.script,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(
		JSON.parse(await readFile(join(h.root, "hobo-ci-acceptance.json"), "utf8")),
		{
			schemaVersion: 1,
			repository: "hobo/test",
			ref: "refs/heads/smoke",
			sha: h.sha,
			runId: "100",
			runAttempt: "1",
			runnerName: h.env.RUNNER_NAME,
			runnerEnvironment: "self-hosted",
			routingAttestation: false,
		},
	);
});
for (const [name, override] of [
	["hosted runner", { RUNNER_ENVIRONMENT: "github-hosted" }],
	["unrecognized runner name", { RUNNER_NAME: "GitHub Actions 1" }],
	[
		"wrong checkout",
		{ EXPECTED_SHA: "0".repeat(40), GITHUB_SHA: "0".repeat(40) },
	],
	["wrong repository", { GITHUB_REPOSITORY: "someone/else" }],
	["wrong event", { GITHUB_EVENT_NAME: "push" }],
] as const) {
	test(`the smoke check rejects ${name}`, async () => {
		const h = await smokeFixture();
		const result = spawnSync(process.execPath, ["--input-type=module"], {
			cwd: h.root,
			env: { ...h.env, ...override },
			input: h.script,
			encoding: "utf8",
		});
		assert.notEqual(result.status, 0);
		await assert.rejects(readFile(join(h.root, "hobo-ci-acceptance.json")));
	});
}
