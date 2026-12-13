import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readWorkspace, selectBuild } from "../dev/build-workspace.mts";
import { selectRelevantChecks } from "../dev/relevant-check-policy.ts";
import {
	affectedLanes,
	cliRootFileReader,
	mainGateScope,
} from "./affected-lanes.mts";
import { loadLanes, type Plan } from "./ci-lanes.mts";
import { planDependentTests, planUnits, readRepo } from "./dependent-tests.mts";

const ROOT_CHECKS = new Set([
	"architecture:guard",
	"case:check",
	"design:lint",
	"docs:coverage",
	"docs:freshness",
	"konsistent",
	"licenses:check",
	"lint:code",
	"lint:docs:changed",
	"lint:shell:changed",
	"lint:slop:changed",
	"plans:guard",
	"secrets:guard",
	"skills:mirror-check",
	"source:guard",
	"standards:check",
]);

export function verificationInstallDirs(
	plan: Pick<Plan, "planned">,
	base: string,
	event: "pull_request" | "merge_group",
): string[] | undefined {
	const files = execFileSync(
		"git",
		["diff", "--name-only", "-z", base, "HEAD"],
		{
			encoding: "utf8",
		},
	)
		.split("\0")
		.filter(Boolean);
	if (
		files.some((file) => file === "package.json" || file.startsWith("scripts/"))
	)
		return undefined;
	const inventory = new Map(loadLanes().map((lane) => [lane.id, lane]));
	const workspaces = readWorkspace(process.cwd());
	const namesByDir = new Map(workspaces.map(({ dir, name }) => [dir, name]));
	const root: {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
		optionalDependencies?: Record<string, string>;
	} = JSON.parse(readFileSync("package.json", "utf8"));
	const names = new Set(workspaces.map(({ name }) => name));
	const seeds = new Set(
		Object.keys({
			...root.dependencies,
			...root.devDependencies,
			...root.optionalDependencies,
		}).filter((name) => names.has(name)),
	);
	const readRoot = cliRootFileReader(base);
	const tasks: Record<string, { dependsOn?: string[] }> =
		JSON.parse(readFileSync("turbo.json", "utf8")).tasks ?? {};
	const laneIds = new Set<string>();
	for (const lane of plan.planned) {
		const id = lane.split(":")[0];
		if (id !== undefined) laneIds.add(id);
	}
	for (const id of laneIds) {
		const lane = inventory.get(id);
		if (!lane) return undefined;
		if (!lane.needs.install) continue;
		switch (id) {
			case "workspace-tests": {
				if (process.env.HOBO_TURBO_USE_AFFECTED === "1") return undefined;
				const repo = readRepo(base);
				if (
					affectedLanes(files, undefined, repo.laneGlobs, readRoot).mode ===
					"all"
				)
					return undefined;
				const tests = planDependentTests(files, repo, readRoot);
				if (tests.mode === "all") return undefined;
				for (const dir of planUnits(tests, repo.workspaces)) {
					const name = namesByDir.get(dir);
					if (!name) return undefined;
					seeds.add(name);
					if (name === "@hobo/site") seeds.add("@hobo/schema-tools");
					const overrides: typeof tasks =
						repo.read(`${dir}/turbo.json`) === undefined
							? {}
							: (JSON.parse(readFileSync(`${dir}/turbo.json`, "utf8")).tasks ??
								{});
					for (const entry of [
						tasks.test,
						tasks[`${name}#test`],
						overrides.test,
					]) {
						for (const dep of entry?.dependsOn ?? []) {
							if (!dep.includes("#")) continue;
							const [workspace, task] = dep.split("#");
							if (!workspace || !names.has(workspace) || task !== "build")
								return undefined;
							seeds.add(workspace);
						}
					}
				}
				break;
			}
			case "release-integration":
				seeds.add("@hobo/cli");
				break;
			case "pr-gate-validation": {
				seeds.add("@hobo/cli");
				seeds.add("@hobo/agent-skills");
				if (files.length === 0) break;
				if (mainGateScope(files, undefined, readRoot).mode === "repo-wide")
					return undefined;
				const { checks } = selectRelevantChecks({
					base,
					files,
					promotion: true,
					workspaceTestsCoveredExternally: true,
					pluginCheckCoveredExternally: true,
					formatCoveredExternally: event === "pull_request",
				});
				if (
					checks.some(
						({ command, args }) =>
							command !== "pnpm" ||
							args[0] !== "run" ||
							!ROOT_CHECKS.has(args[1] ?? ""),
					)
				)
					return undefined;
				break;
			}
			default:
				return undefined;
		}
	}
	return seeds.size === 0
		? ["."]
		: [
				".",
				...selectBuild(workspaces, [...seeds], true).map(
					({ dir }) => `./${dir}`,
				),
			];
}
