import { spawn } from "node:child_process";
import {
	closeSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { parseArgs } from "node:util";
import {
	candidates,
	literalSpecifiers,
	packageName,
	type Workspace,
} from "../ci/job-scope.mts";
import {
	diskSkillTree,
	type SkillTree,
	type StateMachineSelection,
	stateMachineSelection,
} from "../ci/state-machine-scope.mts";
import { uniqueEntries } from "../lib/input-schemas.mts";
import { readRootImports, relativeSpecifier } from "../lib/root-imports.mts";

const MUTATION_SUITE =
	/^\.agents\/skills\/(verify-[^/]+)\/mutations\/[^/]+\.mts$/u;
const PACKAGE_PROOF = /\/(?:model|proof)\/[^/]+\.mts$/u;
const RUNS_ALONE = /\bimport\.meta\.main\b|\bprocess\.argv\[1\]/u;
const MODEL_LANE = "scripts/ci/lanes/pricing-models.sh";
const SCRIPT_TIMEOUT_MS = 900_000;

export const NOT_PROOFS: ReadonlyMap<string, string> = new Map([
	[
		"packages/internal/economics/calculator/model/verify-manifest.mts",
		"checks the manifest file named on its command line",
	],
	[
		"packages/internal/economics/routing/model/quote.mts",
		"prices the observation file named on its command line",
	],
	[
		"packages/internal/providers/iac/alchemy/model/benchmark-induction.mts",
		"times the solver; check-aggregate-proofs.mts holds the proofs",
	],
	[
		"packages/internal/data/postgres/model/usage-month.mts",
		"needs Buf, which this repository does not install",
	],
]);

export type ProofSelection = StateMachineSelection &
	Readonly<{ scripts: readonly string[] }>;

function importsOf(tree: SkillTree, file: string): readonly string[] {
	const rootImports = readRootImports(tree.read("package.json"));
	const source = tree.read(file) ?? "";
	const specifiers = literalSpecifiers(source);
	for (const [, name] of source.matchAll(
		/\bjoin\(\s*import\.meta\.dirname,\s*["']([\w.-]+\.mts)["']\s*\)/gu,
	)) {
		if (name) specifiers.push(`./${name}`);
	}
	return specifiers.map((written) =>
		relativeSpecifier(rootImports, file, written),
	);
}

function importedFile(tree: SkillTree, from: string, specifier: string) {
	if (!specifier.startsWith(".")) return undefined;
	const base = posix.join(posix.dirname(from), specifier);
	return candidates(base).find((path) => tree.isFile(path));
}

function startedDirectly(tree: SkillTree, files: readonly string[]) {
	const imported = new Set(
		files
			.filter((file) => !NOT_PROOFS.has(file))
			.flatMap((file) =>
				importsOf(tree, file).map((specifier) =>
					importedFile(tree, file, specifier),
				),
			),
	);
	return files.filter(
		(file) => !imported.has(file) || RUNS_ALONE.test(tree.read(file) ?? ""),
	);
}

export function mutationSuites(tree: SkillTree): readonly string[] {
	return startedDirectly(
		tree,
		tree
			.list(".agents/skills")
			.filter((path) => MUTATION_SUITE.test(path))
			.sort(),
	);
}

export function packageProofs(tree: SkillTree): readonly string[] {
	const listed = tree.read(MODEL_LANE) ?? "";
	return startedDirectly(
		tree,
		tree.workspaces
			.flatMap(({ dir }) =>
				["model", "proof"].flatMap((name) => tree.list(`${dir}/${name}`)),
			)
			.filter((path) => PACKAGE_PROOF.test(path))
			.sort(),
	).filter((path) => !listed.includes(path) && !NOT_PROOFS.has(path));
}

function packageProofInputs(tree: SkillTree, proof: string) {
	const files = new Set<string>();
	const packages = new Set<string>();
	const byName = uniqueEntries(
		tree.workspaces,
		(ws) => ws.name,
		(first, second) => first.dir === second.dir,
	);
	const byDepth = [...tree.workspaces].sort(
		(a, b) => b.dir.length - a.dir.length,
	);
	const addPackage = (ws: Workspace | undefined) => {
		if (!ws || packages.has(ws.dir)) return;
		packages.add(ws.dir);
		for (const name of ws.dependencies) addPackage(byName.get(name));
	};
	const waiting = [proof];
	for (let file = waiting.pop(); file !== undefined; file = waiting.pop()) {
		if (files.has(file)) continue;
		files.add(file);
		addPackage(byDepth.find(({ dir }) => file?.startsWith(`${dir}/`)));
		for (const specifier of importsOf(tree, file)) {
			addPackage(byName.get(packageName(specifier)));
			const target = importedFile(tree, file, specifier);
			if (target) waiting.push(target);
		}
	}
	return (path: string) =>
		files.has(path) || [...packages].some((dir) => path.startsWith(`${dir}/`));
}

export function proofSelection(
	changed: readonly string[],
	tree: SkillTree = diskSkillTree(),
): ProofSelection {
	const shared = changed.find((path) =>
		[
			"scripts/checks/proof-scripts.mts",
			"scripts/lib/ts-loader.mts",
			"test/setup/install-sqlite-provider.ts",
			MODEL_LANE,
		].includes(path),
	);
	const selection: StateMachineSelection = shared
		? { needed: true, reason: `shared input changed: ${shared}`, skills: "all" }
		: stateMachineSelection(changed, tree);
	const proofs = packageProofs(tree);
	if (selection.skills === "all")
		return { ...selection, scripts: [...mutationSuites(tree), ...proofs] };
	const { skills } = selection;
	const suites = mutationSuites(tree).filter((path) =>
		skills.includes(MUTATION_SUITE.exec(path)?.[1] ?? ""),
	);
	const reached = proofs.filter((proof) =>
		changed.some(packageProofInputs(tree, proof)),
	);
	return {
		needed: selection.needed || reached.length > 0,
		reason: selection.needed
			? selection.reason
			: "a package proof reads the change",
		skills,
		scripts: [...suites, ...reached],
	};
}

function runScript(script: string, log: string): Promise<number> {
	const owner = script.replace(/\/(?:model|proof)\/[^/]+$/u, "");
	const root = process.cwd();
	return new Promise((resolve, reject) => {
		const output = openSync(log, "w");
		try {
			const child = spawn(
				process.execPath,
				[
					"--disable-warning=ExperimentalWarning",
					`--import=${join(root, "scripts/lib/ts-loader.mts")}`,
					`--import=${join(root, "test/setup/install-sqlite-provider.ts")}`,
					join(root, script),
				],
				{
					cwd: owner === script ? root : join(root, owner),
					stdio: ["ignore", output, output],
					timeout: SCRIPT_TIMEOUT_MS,
				},
			);
			child.once("error", reject);
			child.once("close", (status) => resolve(status ?? 1));
		} finally {
			closeSync(output);
		}
	});
}

export async function runScripts(
	scripts: readonly string[],
	jobs: number,
): Promise<readonly string[]> {
	const logs = mkdtempSync(join(tmpdir(), "hobo-proof-scripts-"));
	const waiting = [...scripts.entries()];
	const failed: string[] = [];
	const worker = async () => {
		for (let next = waiting.shift(); next; next = waiting.shift()) {
			const [index, script] = next;
			const log = join(logs, `${index}.log`);
			const started = performance.now();
			const status = await runScript(script, log);
			const seconds = Math.round((performance.now() - started) / 1000);
			console.log(`${status === 0 ? "PASS" : "FAIL"} ${script} (${seconds}s)`);
			if (status === 0) continue;
			failed.push(script);
			console.error(readFileSync(log, "utf8"));
		}
	};
	try {
		const length = Math.min(jobs, scripts.length);
		await Promise.all(Array.from({ length }, worker));
	} finally {
		rmSync(logs, { recursive: true, force: true });
	}
	return failed;
}

if (import.meta.main) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			jobs: { type: "string", default: `${availableParallelism()}` },
			shard: { type: "string", default: "0/1" },
			list: { type: "boolean", default: false },
		},
	});
	const shard = /^(0|[1-9][0-9]*)\/([1-9][0-9]*)$/u.exec(values.shard);
	const index = Number(shard?.[1]);
	const count = Number(shard?.[2]);
	const jobs = Number(values.jobs);
	if (
		!Number.isSafeInteger(index) ||
		!Number.isSafeInteger(count) ||
		index >= count ||
		!/^[1-9][0-9]*$/u.test(values.jobs) ||
		!Number.isSafeInteger(jobs)
	)
		throw new Error("use --shard=INDEX/COUNT and --jobs=COUNT");
	const tree = diskSkillTree();
	const known = [...mutationSuites(tree), ...packageProofs(tree)];
	const unknown = positionals.filter((path) => !known.includes(path));
	if (unknown.length > 0)
		throw new Error(`not a proof script: ${unknown.join(", ")}`);
	const scripts = (positionals.length > 0 ? positionals : known).filter(
		(_, position) => position % count === index,
	);
	if (values.list) console.log(scripts.join("\n"));
	else {
		const failed = await runScripts(scripts, jobs);
		console.log(
			`Ran ${scripts.length} proof scripts; ${failed.length} failed.`,
		);
		if (failed.length > 0) process.exitCode = 1;
	}
}
