import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import {
	CI_RUNNER_BASE_DOCKERFILE,
	CI_RUNNER_BUILD_SCRIPT,
	CI_RUNNER_DOCKERIGNORE,
	CI_RUNNER_IMAGE_VERSION_INPUTS,
	CI_RUNNER_MISE_VERSION,
	type CiRunnerImageVersionInput,
	MISE_LOCK,
	MISE_TOML,
	PLAYWRIGHT_VERSION_INPUT,
} from "./ci-runner-contract.mts";
import { GIT_OUTPUT_MAX_BUFFER } from "./git-output.ts";

const BUILD_CONTEXT = dirname(CI_RUNNER_BUILD_SCRIPT);
const MISE_LOCK_SIDECARS = ".mise/locks";

type UnhashedRead = Readonly<
	| {
			determinedBy: readonly [
				CiRunnerImageVersionInput,
				...CiRunnerImageVersionInput[],
			];
			because: string;
	  }
	| { cannotChangeImage: string }
>;

export const CI_RUNNER_UNHASHED_BUILD_READS = {
	[MISE_LOCK_SIDECARS]: {
		determinedBy: [MISE_LOCK],
		because:
			"mise.lock records the sha256 of each aube-lock.yaml, mise refuses a file that does not match, and it ignores the package.json beside it",
	},
	[`${BUILD_CONTEXT}/base/mise`]: {
		determinedBy: [CI_RUNNER_MISE_VERSION],
		because: "build.sh stages only a mise that reports the pinned version",
	},
	[`${BUILD_CONTEXT}/base/playwright-browsers`]: {
		determinedBy: [PLAYWRIGHT_VERSION_INPUT, CI_RUNNER_DOCKERIGNORE],
		because:
			"each Playwright version downloads one Chromium build, and .dockerignore can leave files of it out of the build context",
	},
	[`${BUILD_CONTEXT}/oci-layout`]: {
		determinedBy: [MISE_LOCK, MISE_TOML, CI_RUNNER_BASE_DOCKERFILE],
		because:
			"mise oci build writes it from the locked tools on top of the base image",
	},
	".github/actions/ci-runner-preflight/mise-installer.sha256": {
		determinedBy: [CI_RUNNER_MISE_VERSION],
		because:
			"it pins the one installer of that version, which verifies the binary it downloads, and build.sh refuses any other version",
	},
	"scripts/lib/mise-path.sh": {
		cannotChangeImage:
			"runs only the pinned installer, and build.sh refuses a mise that is not the pinned version",
	},
	"scripts/ci/runner-image-version.mts": {
		cannotChangeImage:
			"prints the version that ci-runner-contract.mts computes, and that file is hashed",
	},
	"scripts/ci/runner-preflight.mts": {
		cannotChangeImage:
			"runs in a disposable container of the finished candidate and only accepts or refuses it",
	},
	"scripts/ci/runner-image-gc.mts": {
		cannotChangeImage: "removes other image tags after the promotion",
	},
	"scripts/ci/runner-verify-base-digest.mts": {
		cannotChangeImage:
			"asks the registry whether it serves the digest that the hashed Dockerfile pins",
	},
	"scripts/ci/load-worker-oci-layout.mts": {
		cannotChangeImage:
			"copies finished layers into the daemon, which addresses them by digest, and fails unless the tag names the layout's own manifest digest",
	},
} satisfies Readonly<Record<string, UnhashedRead>>;

export type RunnerBuildSources = Readonly<{
	buildScript: string;
	sourcedScripts: readonly string[];
	dockerfile: string;
	trackedFiles: readonly string[];
	versionInputs: readonly string[];
}>;

function trackedFiles(root: string): string[] {
	const listed = spawnSync("git", ["ls-files", "-z", "--cached"], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});
	if (listed.status !== 0)
		throw new Error(`git ls-files failed in ${root}: ${listed.stderr}`);
	return listed.stdout.split("\0").filter(Boolean);
}

const SOURCED_SCRIPT = /^\s*(?:source|\.)\s+"?([\w./-]+)"?\s*$/gmu;

export function readRunnerBuildSources(root: string): RunnerBuildSources {
	const buildScript = readFileSync(join(root, CI_RUNNER_BUILD_SCRIPT), "utf8");
	return {
		buildScript,
		sourcedScripts: [...buildScript.matchAll(SOURCED_SCRIPT)].map(
			([, path = ""]) => readFileSync(join(root, path), "utf8"),
		),
		dockerfile: readFileSync(join(root, CI_RUNNER_BASE_DOCKERFILE), "utf8"),
		trackedFiles: trackedFiles(root),
		versionInputs: CI_RUNNER_IMAGE_VERSION_INPUTS,
	};
}

function commandLines(source: string): string[] {
	return source
		.split("\n")
		.filter((line) => !/^\s*#/u.test(line))
		.join("\n")
		.replace(/\\\n/gu, " ")
		.split("\n");
}

const PATH_ASSIGNMENT = /^\s*(\w+)="?((?:\$\{?\w+\}?|[\w./-])*\/[\w./-]+)"?$/u;

const ENTERS_ROOT = /(?<=(?:^|[\s(;&|])(?:cd|-C)\s+)(["']?)\.\1(?=[\s;)]|$)/gu;
const PRINTED_TEXT =
	/(?<=(?:^|[\s(;&|])echo\s+)(?:"(?:[^"$`]|\$\{?\w+\}?)*"|'[^']*')(?!\s*\|(?!\|))/gu;

function expandVariables(
	text: string,
	values: ReadonlyMap<string, string>,
): string {
	return text.replace(
		/\$(?:\{(\w+)\}|(\w+))/gu,
		(reference, braced: string | undefined, bare: string | undefined) =>
			values.get(braced ?? bare ?? "") ?? reference,
	);
}

export function shellPathReads(
	script: string,
	topLevelNames: ReadonlySet<string>,
): string[] {
	const values = new Map([["root", "."]]);
	const reads = new Set<string>();
	for (const line of commandLines(script)) {
		const assignment = PATH_ASSIGNMENT.exec(line);
		if (assignment?.[1] && assignment[2]) {
			values.set(assignment[1], expandVariables(assignment[2], values));
			continue;
		}
		const isDockerBuild = /^\s*docker build\s/u.test(line);
		const expanded = expandVariables(line, values)
			.replace(ENTERS_ROOT, "")
			.replace(PRINTED_TEXT, "");
		for (const [token] of expanded.matchAll(/[\w./@*?[\]-]+/gu)) {
			if (token.startsWith("/")) continue;
			const path = posix.normalize(token).replace(/\/$/u, "");
			if (path === BUILD_CONTEXT && isDockerBuild) continue;
			const [first = ""] = path.split("/");
			const wholeCheckout =
				path === "." && /(?:^|[\s"'])\.\/?(?:["'\s]|$)/u.test(expanded);
			if (wholeCheckout || (path !== "." && topLevelNames.has(first)))
				reads.add(path);
		}
	}
	return [...reads];
}

function copySources(instruction: string): string[] {
	const [, flags = "", operands = ""] =
		/^(?:COPY|ADD)((?:\s+--\S+)*)\s+(.*)$/isu.exec(instruction) ?? [];
	if (/--from=/u.test(flags)) return [];
	const paths = operands.startsWith("[")
		? (JSON.parse(operands) as string[])
		: operands.trim().split(/\s+/u);
	return paths
		.slice(0, -1)
		.filter((source) => !/^(?:<<|https?:|git@)/u.test(source));
}

function bindMountSources(instruction: string): string[] {
	return [...instruction.matchAll(/--mount=(\S+)/gu)].flatMap(([, options]) => {
		const fields = new Map(
			(options ?? "").split(",").map((field) => {
				const [name = "", value = ""] = field.split("=");
				return [name, value];
			}),
		);
		return (fields.get("type") ?? "bind") !== "bind" || fields.has("from")
			? []
			: [fields.get("source") ?? fields.get("src") ?? "."];
	});
}

export function dockerfileContextReads(dockerfile: string): string[] {
	return commandLines(dockerfile)
		.map((line) => line.trim())
		.flatMap((line) =>
			/^(?:COPY|ADD)\s/iu.test(line)
				? copySources(line)
				: /^RUN\s/iu.test(line)
					? bindMountSources(line)
					: [],
		)
		.map((source) =>
			posix.join(BUILD_CONTEXT, `./${source}`).replace(/\/$/u, ""),
		);
}

const IMPLICIT_CONTEXT_READS = [
	CI_RUNNER_DOCKERIGNORE,
	`${CI_RUNNER_BASE_DOCKERFILE}.dockerignore`,
];
const IMPLICIT_MISE_READS = new RegExp(
	[
		String.raw`^\.?mise(?:\.[\w-]+)*\.(?:toml|lock)$`,
		String.raw`^(?:\.config/)?\.?mise/(?:config(?:\.[\w-]+)*\.toml|conf\.d/.*|mise\.lock)$`,
		String.raw`^\.config/mise(?:\.[\w-]+)*\.toml$`,
		String.raw`^\.tool-versions$`,
	].join("|"),
	"u",
);

export function runnerBuildReadProblems(sources: RunnerBuildSources): string[] {
	const topLevelNames = new Set(
		sources.trackedFiles.map((path) => path.split("/")[0] ?? path),
	);
	const reads = new Set([
		CI_RUNNER_BUILD_SCRIPT,
		...shellPathReads(sources.buildScript, topLevelNames),
		...sources.sourcedScripts
			.flatMap((script) => shellPathReads(script, topLevelNames))
			.filter((path) => path !== "."),
		...dockerfileContextReads(sources.dockerfile),
		...sources.trackedFiles.filter(
			(path) =>
				IMPLICIT_CONTEXT_READS.includes(path) || IMPLICIT_MISE_READS.test(path),
		),
	]);
	const unhashed = Object.keys(CI_RUNNER_UNHASHED_BUILD_READS);
	const isWithin = (path: string, parent: string) =>
		path === parent || path.startsWith(`${parent}/`);
	return [
		...[...reads]
			.filter(
				(path) =>
					!sources.versionInputs.includes(path) &&
					!unhashed.some((parent) => isWithin(path, parent)),
			)
			.map(
				(path) =>
					`${path}: the runner image build reads it, but a change to it does not move the image version; add it to CI_RUNNER_IMAGE_VERSION_INPUTS, or say in CI_RUNNER_UNHASHED_BUILD_READS what determines it`,
			),
		...unhashed
			.filter((parent) => ![...reads].some((path) => isWithin(path, parent)))
			.map(
				(path) =>
					`${path}: the runner image build no longer reads it; remove it from CI_RUNNER_UNHASHED_BUILD_READS`,
			),
	];
}

export function miseLockSidecarProblems(
	miseLock: string,
	sidecars: ReadonlyMap<string, Uint8Array>,
): string[] {
	const digests = new Map(
		[
			...miseLock.matchAll(
				/^aube = \{ path = "([^"]+)", digest = "sha256:([0-9a-f]{64})" \}$/gmu,
			),
		].map(([, path, digest]) => [`${path}/aube-lock.yaml`, digest]),
	);
	const problems = [...digests.keys()]
		.filter((path) => !sidecars.has(path))
		.map((path) => `${path}: ${MISE_LOCK} records it, but it is missing`);
	for (const [path, bytes] of sidecars) {
		const lockPath = join(dirname(path), "aube-lock.yaml");
		if (!digests.has(lockPath))
			problems.push(`${path}: no digest in ${MISE_LOCK} covers it`);
		else if (path === lockPath) {
			if (
				createHash("sha256").update(bytes).digest("hex") !== digests.get(path)
			)
				problems.push(`${path}: its digest is not the one in ${MISE_LOCK}`);
		} else if (path !== join(dirname(path), "package.json"))
			problems.push(`${path}: ${MISE_LOCK} does not determine it`);
	}
	return problems;
}

export function readMiseLockSidecars(root: string): Map<string, Uint8Array> {
	return new Map(
		trackedFiles(root)
			.filter((path) => path.startsWith(`${MISE_LOCK_SIDECARS}/`))
			.map((path) => [path, readFileSync(join(root, path))]),
	);
}
