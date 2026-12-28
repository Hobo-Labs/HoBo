import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

const root = join(import.meta.dirname, "../..");
const workflow = readFileSync(
	join(root, ".github/workflows/release-hobo.yml"),
	"utf8",
);

function job(id: string): string {
	const start = workflow.indexOf(`\n  ${id}:\n`);
	assert.notEqual(start, -1, `release-hobo.yml has no ${id} job`);
	const rest = workflow.slice(start + 1);
	const next = rest.slice(1).search(/\n {2}[a-z0-9_-]+:\n/u);
	return next === -1 ? rest : rest.slice(0, next + 1);
}

const guard = job("release-npm-required");
const guardRelay = job("relay-release-npm-required");
const script = guard.split("        run: |\n")[1] ?? "";
const met = Array.from({ length: 6 }, () => "success").join(" ");

function runGuard(env: Record<string, string>) {
	return spawnSync("bash", ["-e", "-c", script], {
		env: {
			PATH: "/usr/bin:/bin",
			SDK_TAG: "false",
			NPM_PUBLISH: "false",
			...env,
		},
		encoding: "utf8",
	});
}

test("the SDK publication gate runs for every train that would publish npm", () => {
	assert.match(
		guardRelay,
		/needs\.release-main-train-gate\.outputs\.run == 'true'/,
	);
	assert.match(guardRelay, /startsWith\(github\.ref, 'refs\/tags\/sdk-v'\)/);
	assert.match(
		guardRelay,
		/github\.event_name == 'workflow_dispatch' && inputs\.push_images/,
	);
	assert.match(
		guard,
		/\n {4}if: \$\{\{ !cancelled\(\) && needs\.relay-release-npm-required\.result == 'success' \}\}\n/u,
	);
	assert.match(
		guard,
		/\n {4}runs-on: \$\{\{ needs\.relay-release-npm-required\.outputs\.runner \}\}\n/u,
	);
	const npm = job("relay-release-npm");
	for (const need of [
		"route",
		"release-main-train-gate",
		"release-oci-build-tag",
		"release-oci-build-cli",
		"release-hobo-cli",
	]) {
		assert.match(npm, new RegExp(`needs\\.${need}\\.result == 'success'`));
		assert.match(
			guard,
			new RegExp(`\\$\\{\\{ needs\\.${need}\\.result \\}\\}`),
		);
	}
	const qualified =
		"(needs.release-qualify.result == 'success' || needs.release-main-train-gate.outputs.run != 'true')";
	assert.ok(npm.includes(qualified));
	assert.ok(guard.includes(`\${{ ${qualified} && 'success' || 'failure' }}`));
	assert.ok(script);
});

function needsOf(text: string): string[] {
	return (
		/\n {4}needs: \[([^\]]*)\]/u
			.exec(text)?.[1]
			?.split(",")
			.map((need) => need.trim()) ?? []
	).sort();
}

test("the gate mirrors every clause of release-npm's condition except the switch", () => {
	const npm = job("relay-release-npm");
	const condition = /\n {4}if: >-\n((?: {6}.*\n)+)/u
		.exec(npm)?.[1]
		?.replace(/\s+/gu, " ")
		.trim();
	assert.equal(
		condition,
		[
			"!cancelled() &&",
			"needs.route.result == 'success' &&",
			"needs.release-main-train-gate.result == 'success' &&",
			"needs.release-main-train-gate.outputs.npm_publish == 'true' &&",
			"needs.release-oci-build-tag.result == 'success' &&",
			"needs.release-oci-build-cli.result == 'success' &&",
			"(needs.release-qualify.result == 'success' || needs.release-main-train-gate.outputs.run != 'true') &&",
			"( needs.release-main-train-gate.outputs.run == 'true' || startsWith(github.ref, 'refs/tags/sdk-v') || (github.event_name == 'workflow_dispatch' && inputs.push_images) ) &&",
			"needs.release-hobo-cli.result == 'success'",
		].join(" "),
	);
	assert.deepEqual(
		needsOf(guardRelay).filter((need) => need !== "release-npm"),
		needsOf(npm),
	);
	assert.deepEqual(
		needsOf(guard),
		[...needsOf(guardRelay), "relay-release-npm-required"].sort(),
	);
	assert.deepEqual(
		needsOf(job("release-npm")),
		[...needsOf(npm), "relay-release-npm"].sort(),
	);
	const prerequisites = /PREREQUISITES: >-\n((?: {12}.*\n)+)/u
		.exec(guard)?.[1]
		?.trim()
		.split(/\s*\n\s*/u);
	assert.equal(prerequisites?.length, 6);
});

const settingPath = "scripts/release/npm-publication.json";
const gate = job("release-main-train-gate");
const settingScript =
	/\n {8}id: npm\n {8}run: \|\n((?: {10}.*\n)+)/u.exec(gate)?.[1] ?? "";

function readSetting(text: string) {
	const cwd = mkdtempSync(join(tmpdir(), "hobo-npm-publication-"));
	try {
		mkdirSync(join(cwd, "scripts/release"), { recursive: true });
		writeFileSync(join(cwd, settingPath), text);
		writeFileSync(join(cwd, "output"), "");
		const { status } = spawnSync("bash", ["-e", "-c", settingScript], {
			cwd,
			env: { PATH: "/usr/bin:/bin", GITHUB_OUTPUT: join(cwd, "output") },
		});
		return { status, output: readFileSync(join(cwd, "output"), "utf8") };
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

test("npm publication stays off until a commit to main turns it on", () => {
	assert.deepEqual(readSetting(readFileSync(join(root, settingPath), "utf8")), {
		status: 0,
		output: "npm_publish=false\n",
	});
	assert.match(
		gate,
		/\n {6}npm_publish: \$\{\{ steps\.npm\.outputs\.npm_publish \}\}\n/u,
	);
	assert.match(
		gate,
		/if: env\.MAIN_TRAIN != 'true'\n {8}uses: actions\/checkout@[0-9a-f]{40}\n {8}with:\n {10}ref: refs\/heads\/main\n/u,
	);
	assert.match(
		guard,
		/NPM_PUBLISH: \$\{\{ needs\.release-main-train-gate\.outputs\.npm_publish \}\}/u,
	);
	assert.doesNotMatch(workflow, /\bvars\./u);
});

test("the release gate refuses a malformed npm publication setting", () => {
	assert.deepEqual(readSetting('{\n\t"publish": true\n}\n'), {
		status: 0,
		output: "npm_publish=true\n",
	});
	for (const text of [
		"",
		"{}",
		"true",
		'{"publish": "true"}',
		'{"publish": true, "channel": "alpha"}',
	])
		assert.deepEqual(readSetting(text), { status: 1, output: "" }, text);
});

test("the gate passes a published SDK and an owner switch-off, and fails anything else", () => {
	assert.equal(runGuard({ NPM_RESULT: "success" }).status, 0);
	const off = runGuard({ NPM_RESULT: "skipped", PREREQUISITES: met });
	assert.equal(off.status, 0);
	assert.match(off.stdout, /::notice title=npm not published::/u);
	assert.equal(runGuard({}).status, 1);
	assert.equal(
		runGuard({ NPM_RESULT: "failure", PREREQUISITES: met }).status,
		1,
	);
	assert.equal(
		runGuard({ NPM_RESULT: "cancelled", PREREQUISITES: met }).status,
		1,
	);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met.replace(/success$/u, "failure"),
		}).status,
		1,
	);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met.split(" ").slice(1).join(" "),
		}).status,
		1,
	);
	assert.equal(runGuard({ NPM_RESULT: "skipped" }).status, 1);
	for (const NPM_PUBLISH of ["true", ""])
		assert.equal(
			runGuard({ NPM_RESULT: "skipped", PREREQUISITES: met, NPM_PUBLISH })
				.status,
			1,
		);
	assert.equal(
		runGuard({
			NPM_RESULT: "skipped",
			PREREQUISITES: met,
			SDK_TAG: "true",
		}).status,
		1,
	);
	assert.equal(
		runGuard({ NPM_RESULT: "skipped", PREREQUISITES: met, SDK_TAG: "" }).status,
		1,
	);
	assert.equal(runGuard({ NPM_RESULT: "success", SDK_TAG: "true" }).status, 0);
	assert.match(
		guard,
		/SDK_TAG: \$\{\{ startsWith\(github\.ref, 'refs\/tags\/sdk-v'\) \}\}/u,
	);
});

test("release tags require the SDK publication gate except an independent CLI tag", () => {
	const main = job("relay-release-tag");
	const independent = job("relay-release-github");
	assert.match(main, /needs\.release-npm-required\.result == 'success' &&/);
	assert.match(main, /needs: \[[^\]]*release-npm-required/);
	assert.match(
		independent,
		/\(startsWith\(github\.ref, 'refs\/tags\/cli-v'\) \|\| needs\.release-npm-required\.result == 'success'\) &&/,
	);
	assert.match(independent, /needs: \[[^\]]*release-npm-required/);
	assert.match(
		job("release-tag"),
		/needs: \[relay-release-tag, [^\]]*release-npm-required/,
	);
	assert.match(
		job("release-github"),
		/needs: \[relay-release-github, [^\]]*release-npm-required/,
	);
});
