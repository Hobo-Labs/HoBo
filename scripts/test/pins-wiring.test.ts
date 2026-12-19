import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadLanes, matchesLaneInputs } from "../ci/ci-lanes.mts";
import { parsePins } from "../lib/pins.ts";
import { gitlinkOf, modulesUrl, sameRepo } from "../lib/pins-git.ts";
import { REPO_ROOT } from "./support/pins-support.ts";

const read = (path: string): string =>
	readFileSync(join(REPO_ROOT, path), "utf8");

function jobText(workflow: string, job: string): string {
	const lines = workflow.split("\n");
	const rest = lines.slice(lines.indexOf(`  ${job}:`) + 1);
	const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/u.test(line));
	return rest.slice(0, end === -1 ? rest.length : end).join("\n");
}

const BOOTSTRAP =
	"node --experimental-strip-types scripts/dev/bootstrap-siblings.mts";

const escaped = (text: string): string =>
	text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function pullRequestPath(): string {
	const fabric = read(".github/workflows/hobo-ci.yml");
	const actions = [
		...new Set(
			[...fabric.matchAll(/uses: \$\/\.github\/actions\/([\w-]+)/gu)].map(
				([, name]) => `.github/actions/${name}/action.yml`,
			),
		),
	];
	const lanes = loadLanes()
		.filter(({ events }) => events.includes("pull_request"))
		.map(({ id }) => `scripts/ci/lanes/${id}.sh`);
	return [
		".github/workflows/hobo-ci.yml",
		".mise/tasks/fabric.toml",
		"scripts/ci/workflow.mts",
		...actions,
		...lanes,
	]
		.map(read)
		.join("\n");
}

describe("pins wiring", () => {
	const scripts = JSON.parse(read("package.json")).scripts;

	it("pins:status, pins:fetch and pins:bump are the script's three verbs", () => {
		assert.equal(scripts["pins:status"], `${BOOTSTRAP} --status`);
		assert.equal(scripts["pins:fetch"], `${BOOTSTRAP} --fetch`);
		assert.equal(scripts["pins:bump"], `${BOOTSTRAP} --bump`);
	});

	it("setup initialises the pins before it installs, so the submodule exists first", () => {
		const parts = String(scripts.setup).split(" && ");
		assert.equal(parts[0], BOOTSTRAP);
		assert.deepEqual(parts.slice(1), [
			"bash scripts/dev/bootstrap.sh --project-only",
			"pnpm run install:check",
		]);
	});

	it("a missing submodule is remedied with pins:fetch, not a hand-typed git command", () => {
		const cli = read("scripts/dev/cli.ts");
		assert.match(cli, /pnpm run pins:fetch ts-autocode/);
		assert.doesNotMatch(
			cli,
			/git submodule update --init external\/ts-autocode/,
		);
	});

	it("the pins-status lane checks the pins offline whenever a pull request or merge group touches them", () => {
		const lane = loadLanes().find(({ id }) => id === "pins-status");
		assert.ok(lane, "scripts/ci/lanes/pins-status.json defines the lane");
		assert.deepEqual(lane.events, ["pull_request", "merge_group"]);
		assert.equal(lane.needs.install, false);
		const pins = parsePins(read("tools/pins/siblings.json"));
		for (const input of [
			"tools/pins/siblings.json",
			".gitmodules",
			"scripts/dev/bootstrap-siblings.mts",
			"scripts/lib/pins-git.ts",
			...Object.values(pins.git).map(({ path }) => path),
		])
			assert.ok(matchesLaneInputs(lane, [input]), `${input} selects the lane`);
		assert.match(
			read("scripts/ci/lanes/pins-status.sh"),
			new RegExp(`^${escaped(`${BOOTSTRAP} --status --offline`)}$`, "mu"),
		);
		assert.match(
			jobText(read(".github/workflows/hobo-ci.yml"), "validate"),
			/submodules: \$\{\{ github\.event_name != 'push' && 'recursive' \|\| 'false' \}\}/u,
			"validation checks pull requests and merge groups out with their submodules",
		);
	});

	it("every repository program the retired lane bucket ran is still run on the pull request path", () => {
		const programs: readonly { script: string; mode?: string }[] = [
			{ script: "scripts/dev/bootstrap-siblings.mts", mode: "--status" },
			{ script: "scripts/ci/deps-layer.mts", mode: "link" },
			{ script: "scripts/ci/deps-layer.mts", mode: "check" },
			{ script: "scripts/dev/ensure-ts-autocode-links.mts" },
			{ script: "scripts/ci/pnpm-install.mts", mode: "--frozen-lockfile" },
			{ script: "scripts/ci/ci-lanes.mts", mode: "run" },
			{ script: "scripts/ci/turbo-cache-prune.mts" },
		];
		const path = pullRequestPath();
		const dropped = programs
			.filter(
				({ script, mode }) =>
					!new RegExp(
						`${escaped(script)}${mode ? `["',\\s]+${escaped(mode)}\\b` : ""}`,
						"u",
					).test(path),
			)
			.map(({ script, mode }) => `${script}${mode ? ` ${mode}` : ""}`);
		assert.deepEqual(
			dropped,
			[],
			"no pull request workflow or lane runs these",
		);
	});

	it("the setup docs name the three verbs", () => {
		for (const doc of ["README.md", "CONTRIBUTING.md", "AGENTS.md"]) {
			const text = read(doc);
			for (const verb of ["pins:status", "pins:fetch", "pins:bump"]) {
				assert.ok(text.includes(verb), `${doc} mentions ${verb}`);
			}
		}
	});
});

describe("the committed manifest", () => {
	const pins = parsePins(read("tools/pins/siblings.json"));

	it("names every submodule .gitmodules registers, at the same repository", () => {
		for (const [name, pin] of Object.entries(pins.git)) {
			const recorded = modulesUrl(REPO_ROOT, pin.path);
			assert.ok(
				recorded !== null,
				`${name}: ${pin.path} is registered in .gitmodules`,
			);
			assert.ok(
				sameRepo(recorded, pin.repo),
				`${name}: ${recorded} is ${pin.repo}`,
			);
		}
		const registered = read(".gitmodules").match(/^\s*path = (.+)$/gmu) ?? [];
		assert.equal(
			registered.length,
			Object.keys(pins.git).length,
			".gitmodules registers exactly the git pins",
		);
	});

	it("pins ts-autocode at a full commit id in the index", () => {
		assert.match(
			gitlinkOf(REPO_ROOT, "external/ts-autocode"),
			/^[0-9a-f]{40}$/u,
		);
	});
});
