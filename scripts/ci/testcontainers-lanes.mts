import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";
import { LANE_DIR, loadLanes } from "./ci-lanes.mts";

export type DockerLaneScript = Readonly<{
	id: string;
	docker: boolean;
	script: string;
}>;

export type TestcontainersSuite = Readonly<{
	path: string;
	packageName: string;
	packagePath: string;
	source: string;
}>;

const IMPORTS_TESTCONTAINERS =
	/^[^'"`\n]*\b(?:from\s+|import\(\s*)["']testcontainers["']/mu;
const LANE_OPT_IN = /^\s*export\s+(HOBO_[A-Z0-9_]+)=1\s*$/gmu;

export function importsTestcontainers(source: string): boolean {
	return IMPORTS_TESTCONTAINERS.test(source);
}

function laneOptIns(script: string): string[] {
	return [...script.matchAll(LANE_OPT_IN)].flatMap((match) =>
		match[1] === undefined ? [] : [match[1]],
	);
}

function runsSuite(
	lane: DockerLaneScript,
	suite: TestcontainersSuite,
): boolean {
	return (
		lane.script.includes(`--filter=${suite.packageName}`) &&
		lane.script.includes(suite.path.slice(suite.packagePath.length + 1))
	);
}

export function testcontainersLaneViolations(
	suites: readonly TestcontainersSuite[],
	lanes: readonly DockerLaneScript[],
): string[] {
	const violations: string[] = [];
	for (const suite of suites) {
		const running = lanes.filter((lane) => runsSuite(lane, suite));
		const dockerLanes = running.filter((lane) => lane.docker);
		for (const lane of running.filter((candidate) => !candidate.docker))
			violations.push(
				`${suite.path}: lane ${lane.id} runs this Testcontainers suite without needs.docker`,
			);
		if (dockerLanes.length === 0) {
			violations.push(
				`${suite.path}: imports testcontainers, but no Docker lane runs it`,
			);
			continue;
		}
		const gated = dockerLanes.some((lane) =>
			laneOptIns(lane.script).some((name) =>
				suite.source.includes(`process.env.${name}`),
			),
		);
		if (!gated)
			violations.push(
				`${suite.path}: not gated on a variable its Docker lane exports, so workspace shards start it`,
			);
	}
	return violations;
}

export function repositoryTestcontainersSuites(
	root: string,
): TestcontainersSuite[] {
	const files = execFileSync(
		"git",
		["ls-files", "-z", "--", "*.test.ts", "*.test.mts", ":!external/**"],
		{ cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	)
		.split("\0")
		.filter(
			(path) => path !== "" && !path.startsWith("scripts/test/fixtures/"),
		);
	const workspaces = readWorkspaceInventory(root)
		.filter(({ dir }) => dir !== "." && dir !== "")
		.sort((left, right) => right.dir.length - left.dir.length);
	return files.flatMap((path) => {
		const source = readFileSync(join(root, path), "utf8");
		if (!importsTestcontainers(source)) return [];
		const owner = workspaces.find(({ dir }) => path.startsWith(`${dir}/`));
		if (owner === undefined)
			throw new Error(`${path} is not inside a workspace package`);
		return [{ path, packageName: owner.name, packagePath: owner.dir, source }];
	});
}

export function repositoryDockerLaneScripts(root: string): DockerLaneScript[] {
	return loadLanes(join(root, LANE_DIR)).flatMap((lane) => {
		const scriptPath = join(root, LANE_DIR, `${lane.id}.sh`);
		if (!existsSync(scriptPath)) return [];
		return [
			{
				id: lane.id,
				docker: lane.needs.docker,
				script: readFileSync(scriptPath, "utf8"),
			},
		];
	});
}
