import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createWalker,
	exportTarget,
	planDependentTests,
	readRepo,
	shardTestPlan,
	sharedWorkspaceCommands,
	type TestGraph,
	type TestPlan,
	turboTestGraph,
} from "../ci/dependent-tests.mts";
import { loadWorkspaceDurations } from "../ci/workspace-test-durations.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import {
	isManualVerificationTest,
	isManualVerificationWorkspace,
} from "../lib/manual-verification-tests.mts";

readsLiveTree(
	"**/*.{ts,tsx,mts,mjs}",
	"**/*.json",
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/README.md",
);

const repo = readRepo();

function scoped(plan: TestPlan) {
	assert.equal(plan.mode, "scoped");
	if (plan.mode !== "scoped") throw new Error("unreachable");
	return {
		full: plan.full,
		subsets: Object.fromEntries(plan.subsets),
		skipped: plan.skipped,
	};
}

describe("workspace test shards on this repository", () => {
	it("runs a large Alchemy Rivet subset as four native Vitest shards over one build", () => {
		const dir = "packages/internal/providers/iac/alchemy-rivet";
		const files = [...repo.files]
			.filter(
				(file) => file.startsWith(`${dir}/test/`) && file.endsWith(".test.ts"),
			)
			.map((file) => file.slice(dir.length + 1));
		const plan: TestPlan = {
			mode: "scoped",
			full: [],
			subsets: new Map([[dir, files]]),
			skipped: [],
		};
		const durations = loadWorkspaceDurations();
		const shards = Array.from({ length: 4 }, (_, index) =>
			shardTestPlan(
				plan,
				repo.workspaces,
				index,
				4,
				durations,
				undefined,
				repo,
			),
		);
		const packageGraph: TestGraph = () => [
			{
				taskId: "@hobo/iac-alchemy-rivet#build",
				task: "build",
				directory: dir,
				dependencies: [],
			},
			{
				taskId: "@hobo/iac-alchemy-rivet#test",
				task: "test",
				directory: dir,
				dependencies: ["@hobo/iac-alchemy-rivet#build"],
			},
		];
		let reads = 0;
		const commands = sharedWorkspaceCommands(
			shards,
			(dirs) => {
				assert.deepEqual(dirs, [dir]);
				reads++;
				return packageGraph(dirs);
			},
			"4",
			durations,
			repo,
		);
		assert.ok(commands);
		assert.deepEqual(
			commands.build.filter((arg) => arg.endsWith("#build")),
			["@hobo/iac-alchemy-rivet#build"],
		);
		assert.equal(commands.tests.flat().length, 4);
		assert.equal(reads, 1);
		for (const [index, command] of commands.tests.flat().entries()) {
			assert.ok(command.args.includes(`--shard=${index + 1}/4`));
			assert.ok(
				command.args.includes(
					"--config=../../../../scripts/ci/rivet-vitest-shard.config.ts",
				),
			);
			assert.ok(command.args.includes("--cache=local:,remote:"));
			assert.deepEqual(command.args.slice(-files.length), files);
		}
	});
	it("keeps CI publishing policy manual and provider build changes in scope", () => {
		const dir = "packages/internal/providers/ci/gh-actions";
		const publisher = `${dir}/deploy/ci-runner/deps/publish-deps.sh`;
		const scoped = planDependentTests(
			[publisher, `${dir}/deploy/ci-runner/README.md`],
			repo,
		);
		assert.equal(scoped.mode, "scoped");
		assert.ok(!scoped.full.includes(dir));
		assert.ok(!scoped.subsets.has("apps/cli"));
		const readers = scoped.subsets.get(dir);
		assert.ok(readers?.includes("test/deployment.test.ts"));
		assert.ok(readers?.includes("test/main-gate-image-wait.test.ts"));
		assert.ok(
			isManualVerificationTest("scripts/test/deps-image-scope.test.ts"),
		);
		const mixed = planDependentTests(
			[publisher, publisher.replace("publish-deps", "build-deps")],
			repo,
		);
		assert.equal(mixed.mode, "scoped");
		assert.ok(mixed.full.includes(dir));
	});
	it("keeps CLI test file filters unambiguous", () => {
		const prefix = "apps/cli/";
		const files = [...repo.files]
			.filter(
				(file) =>
					file.startsWith(prefix) &&
					/\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file),
			)
			.map((file) => file.slice(prefix.length).toLocaleLowerCase());
		assert.equal(
			new Set(files).size,
			files.length,
			"case-insensitive test paths must be unique",
		);
		for (const selected of files)
			for (const candidate of files)
				if (candidate !== selected)
					assert.ok(
						!candidate.includes(selected),
						`${selected} also matches ${candidate}`,
					);
	});
	it("carries every automatic workspace suite in exactly one shard", () => {
		const tasks = turboTestGraph([]);
		const tested = [
			...new Set(
				tasks
					.filter(
						(task) =>
							task.task === "test" &&
							!isManualVerificationWorkspace(task.directory),
					)
					.map((task) => task.directory),
			),
		].sort();
		assert.ok(tested.length > 0);
		const { workspaces } = repo;
		const parts = [0, 1, 2, 3].map((index) =>
			shardTestPlan(
				{ mode: "all", reason: "global input" },
				workspaces,
				index,
				4,
				undefined,
				() => tasks,
			),
		);
		const carried = parts.flatMap((part) =>
			part.mode === "scoped"
				? [...part.full, ...(part.vitestShards?.keys() ?? [])]
				: [],
		);
		assert.deepEqual([...new Set(carried)].sort(), tested);
		const whole = parts.flatMap((part) =>
			part.mode === "scoped" ? part.full : [],
		);
		assert.equal(new Set(whole).size, whole.length);
		const sliceDirs = new Set(
			parts.flatMap((part) =>
				part.mode === "scoped" ? [...(part.vitestShards?.keys() ?? [])] : [],
			),
		);
		assert.ok(sliceDirs.size > 0, "expected apps/cli to be sliced");
		const seen = new Map<string, number>();
		for (const part of parts) {
			if (part.mode !== "scoped") continue;
			for (const [dir, spec] of part.vitestShards ?? new Map()) {
				assert.ok(!part.full.includes(dir), `${dir} both whole and sliced`);
				assert.ok(spec.count > 1, `${dir} sliced into ${spec.count}`);
				for (const index of spec.indexes) {
					assert.ok(
						index >= 0 && index < spec.count,
						`${dir} index ${index} of ${spec.count}`,
					);
					const key = `${dir}:${index}`;
					assert.ok(!seen.has(key), `${key} carried twice`);
					seen.set(key, spec.count);
				}
			}
		}
		for (const [key, count] of seen)
			assert.equal(
				[...seen.keys()].filter((other) =>
					other.startsWith(`${key.split(":")[0]}:`),
				).length,
				count,
				`${key}: all ${count} file shards carried`,
			);
	});
});

describe("the repository's own plans", { concurrency: true }, () => {
	const plan = (path: string) => scoped(planDependentTests([path], repo));

	it("keeps the standalone build and compiler suites out of shell-only changes", () => {
		const selected = plan("packages/internal/core/cli-shell/src/render.ts");
		assert.ok(selected.full.includes("packages/internal/core/cli-shell"));
		assert.ok(
			selected.full.includes("packages/internal/core/commands") ||
				selected.subsets["packages/internal/core/commands"]?.includes(
					"test/shell.test.ts",
				),
		);
		for (const owner of [
			"packages/internal/core/app-build",
			"packages/internal/core/codegen",
			"packages/internal/core/app-scaffold",
			"packages/internal/core/app-loader",
			"packages/internal/core/deployment-client",
		]) {
			assert.ok(!selected.full.includes(owner));
			assert.equal(selected.subsets[owner], undefined);
		}
	});

	it("keeps generated runtime fixtures without running unrelated CLI tests", () => {
		const dir = "packages/internal/core/commands";
		const selected = plan(
			"packages/internal/runtime/core/src/notification-wit-host.ts",
		);
		const files = selected.subsets["packages/internal/core/codegen"];
		assert.ok(files?.includes("test/codegen-app-compilation.test.ts"));
		assert.ok(files?.includes("test/generated-runtime-execution.test.ts"));
		assert.ok(!selected.full.includes(dir));
		assert.ok(!selected.full.includes("packages/internal/core/app-build"));
		assert.ok(
			!selected.subsets["packages/internal/core/app-build"]?.includes(
				"test/build-real-componentize.test.ts",
			),
		);
		assert.ok(!selected.subsets[dir]?.includes("test/shell.test.ts"));
		assert.ok(
			plan("packages/internal/core/kernel/src/index.ts").full.includes(dir),
		);
	});

	it("traces live Rivet fixtures separately from provider registration and unrelated hosts", () => {
		const { reaches } = createWalker(repo);
		const root = "tools/rivet-composition/test/";
		const provider = "packages/internal/providers/iac/alchemy-rivet/src/";
		const core = "packages/internal/runtime/core/src/";
		const matrix = `${root}rivet-composed-live.test.ts`;
		const storage = `${root}rivet-composed-storage-component.test.ts`;
		for (const entry of [matrix, storage]) {
			for (const leaf of [
				`${provider}rivet-bindle-messaging.ts`,
				`${provider}rivet-kv-client.ts`,
				`${provider}rivet-topic-application.ts`,
				`${core}bindle-async-component.ts`,
			]) {
				assert.equal(reaches(entry, new Set([leaf]), true), leaf);
			}
			for (const leaf of [
				`${core}notification-wit-host.ts`,
				`${provider}rivet-http-job.ts`,
			]) {
				assert.equal(reaches(entry, new Set([leaf]), true), undefined);
			}
		}
		for (const [entry, other, fixture] of [
			[matrix, storage, "matrix-main.mjs"],
			[storage, matrix, "storage-main.mjs"],
		] as const) {
			const leaf = `${root}fixtures/${fixture}`;
			assert.equal(reaches(entry, new Set([leaf]), true), leaf);
			assert.equal(reaches(other, new Set([leaf]), true), undefined);
		}
		const component = `${core}bindle-storage-component.ts`;
		assert.equal(reaches(storage, new Set([component]), true), component);
		assert.equal(reaches(matrix, new Set([component]), true), undefined);
		for (const name of [
			"rivet-bucket-record",
			"rivet-kv-record",
			"rivet-bindle-kv",
			"rivet-bindle-bucket",
			"rivet-bindle-messaging",
		]) {
			assert.equal(
				reaches(
					`${provider + name}.ts`,
					new Set([
						`${provider}rivet-standalone.ts`,
						`${provider}rivet-multi.ts`,
					]),
					true,
				),
				undefined,
				name,
			);
		}
	});

	it("keeps Alchemy execution checks off CD placement while retaining provider plans", () => {
		const engine = plan(
			"packages/internal/providers/iac/alchemy/src/runtime-effect-fence.ts",
		);
		assert.ok(engine.full.includes("packages/internal/providers/iac/alchemy"));
		assert.ok(!engine.full.includes("apps/cli"));
		assert.ok(
			!engine.subsets["apps/cli"]?.includes("test/cd-placement.test.ts"),
		);
		assert.ok(!engine.full.includes("apps/cd"));
		assert.equal(engine.subsets["apps/cd"], undefined);
		for (const [dir, file] of [
			["cloud/aws-yard", "aws-http-plan"],
			["cloud/cloudflare-yard", "cloudflare-container-plan"],
			["iac/alchemy-rivet", "rivet-namespace"],
		] as const) {
			const path = `packages/internal/providers/${dir}`;
			assert.ok(engine.subsets[path]?.includes(`test/${file}.test.ts`), path);
		}
	});

	it("propagates existing connection edits through CD and the CLI", () => {
		const owner = "packages/internal/providers/iac/alchemy-contracts";
		const change = plan(`${owner}/src/existing-connection.ts`);
		assert.ok(change.full.includes(owner));
		assert.ok(
			change.subsets["apps/cd"]?.includes("test/vercel-connection.test.ts"),
		);
		assert.ok(
			change.subsets["apps/cli"]?.includes("test/cd-placement.test.ts"),
		);
		assert.ok(
			change.subsets["tools/iac-alchemy-integration"]?.includes(
				"test/existing-connection.test.ts",
			),
		);
	});

	for (const [owner, file] of [
		["packages/internal/core/cli-shell", "test/shell-render.test.ts"],
		["packages/internal/core/app-loader", "test/http.test.ts"],
		["packages/internal/core/app-scaffold", "test/new.test.ts"],

		["packages/internal/core/commands", "test/shell.test.ts"],
		["packages/internal/core/codegen", "test/codegen-tree-safety.test.ts"],
		[
			"packages/internal/core/app-build",
			"test/build-real-componentize.test.ts",
		],
		["tools/control-plane-integration", "test/desired-state.test.ts"],
		["tools/provider-conformance", "test/chaos-resolver.test.ts"],
		["tools/provider-planning", "test/sdk-kv-planning.test.ts"],
		[
			"packages/internal/core/deployment-client",
			"test/hosting-custody.oracle.test.ts",
		],
		[
			"packages/internal/core/deployment-client",
			"test/session.contract.test.ts",
		],
	] as const)
		it(`limits a private test edit to ${owner}/${file}`, () => {
			const result = plan(`${owner}/${file}`);
			assert.deepEqual(result.full, []);
			assert.deepEqual(result.subsets, { [owner]: [file] });
		});

	it("keeps the service emulator integration in its own test workspace", () => {
		const dir = "tools/service-emulators";
		const result = plan(`${dir}/test/service-emulators.test.ts`);
		assert.deepEqual(result.full, []);
		assert.deepEqual(result.subsets, {
			[dir]: ["test/service-emulators.test.ts"],
		});
	});

	it("keeps provider boundary checks for a Vercel unit test without selecting CLI consumers", () => {
		const dir = "packages/internal/providers/cloud/vercel";
		const result = plan(`${dir}/test/vercel-promote.test.ts`);
		assert.deepEqual(result.full, []);
		assert.deepEqual(result.subsets, {
			[dir]: ["test/vercel-promote.test.ts"],
			"packages/internal/testing/conformance": [
				"test/boundaries-tier-parity.test.ts",
				"test/boundaries.test.ts",
			],
		});
	});

	it("keeps the manifest tests that read relocated control-plane tests", () => {
		const result = plan(
			"tools/control-plane-integration/test/placement.test.ts",
		);
		assert.ok(
			result.subsets["tools/manifest-round-trip"]?.includes(
				"test/round-trip.test.ts",
			),
		);
		assert.ok(
			result.subsets["packages/internal/manifest/declaration"]?.includes(
				"test/provenance.test.ts",
			),
		);
	});

	it("runs a test that imports another package's source by relative path", () => {
		assert.ok(
			plan("packages/internal/economics/broker/src/budget-signals.ts").subsets[
				"packages/internal/ci/core"
			]?.includes("test/ci-routing.test.ts"),
		);
	});

	for (const dir of [
		"packages/internal/core/kernel",
		"packages/internal/core/commands",
		"packages/internal/core/codegen",
		"packages/internal/core/app-build",
		"packages/internal/core/policy",
	])
		it(`runs the dependents of ${dir} when its manifest or tsconfig changes`, () => {
			const manifestOf = JSON.parse(repo.read(`${dir}/package.json`) ?? "{}");
			const entry = exportTarget(manifestOf, ".") ?? "";
			const source = `${dir}/${entry.replace(/^\.\/dist\//u, "src/").replace(/\.js$/u, ".ts")}`;
			assert.ok(repo.files.has(source), source);
			const byEntry = plan(source);
			assert.ok(byEntry.full.length + Object.keys(byEntry.subsets).length > 1);
			for (const input of [`${dir}/package.json`, `${dir}/tsconfig.json`]) {
				const byInput = planDependentTests([input], repo);
				if (byInput.mode === "all") {
					assert.equal(
						createWalker(repo).reaches(
							"vitest.config.ts",
							new Set([input]),
							true,
						),
						input,
						byInput.reason,
					);
					continue;
				}
				for (const whole of byEntry.full)
					assert.ok(byInput.full.includes(whole), `${input}: ${whole}`);
				for (const [pkg, files] of Object.entries(byEntry.subsets))
					for (const file of files)
						assert.ok(
							byInput.full.includes(pkg) ||
								byInput.subsets.get(pkg)?.includes(file),
							`${input}: ${pkg}/${file}`,
						);
			}
		});

	it("plans a generated @hobo/core leaf by what imports it, not by core's `./`", () => {
		const leaf =
			"packages/internal/core/kernel/src/_generated/actor_host_port_pb.ts";
		assert.ok(
			repo.files.has(leaf),
			`${leaf} is gone: use another generated file of @hobo/core that none of its modules imports`,
		);
		const { reaches } = createWalker(repo);
		const through = [...repo.files]
			.filter(
				(file) =>
					file.startsWith("packages/internal/core/kernel/src/") &&
					file !== leaf &&
					reaches(file, new Set([leaf]), true) === leaf,
			)
			.sort();
		assert.deepEqual(
			through,
			[],
			`these modules of @hobo/core reach ${leaf}: ${through.join(", ")}. If one now imports it, the file is no longer a leaf: list its importers here or use another leaf. If none does, a string literal is read as a path again (the bare \`./\` edge).`,
		);
		const { full, skipped } = plan(leaf);
		assert.ok(full.includes("packages/internal/core/kernel"));
		for (const dir of [
			"packages/internal/economics/broker",
			"packages/internal/core/contracts",
			"packages/internal/data/events",
		])
			assert.ok(
				skipped.includes(dir),
				`${dir} is not skipped for a change to ${leaf}. If one of its tests now reaches that file, or the walk gives up on one (a computed import(), a literal naming a directory that holds packages), name another dependent that only imports @hobo/core; otherwise importing @hobo/core selects every dependent again.`,
			);
	});
});
