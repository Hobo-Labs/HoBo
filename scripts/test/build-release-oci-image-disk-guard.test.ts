import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DockerCommandResult } from "../lib/runner-job-disk-prune.mts";
import { ensureReleaseOciDiskHeadroom } from "../lib/release-oci-disk-guard.mts";

const GIB = 1024 * 1024 * 1024;
const DOCKER_ROOT = "/var/lib/docker";
const WORKSPACE = "/job";
const root = join(import.meta.dirname, "..", "..");
const TOOLCHAIN = "ghcr.io/hobo-labs/hobo-ci-worker:local";
const SAFE_PRUNE = ["info -f {{.DockerRootDir}}", "image prune -f"];

function ok(stdout = ""): DockerCommandResult {
	return { status: 0, stdout, stderr: "" };
}

function commands(docker: string[][]): string[] {
	return docker.map((args) => args.join(" "));
}

function sourceBetween(
	source: string,
	startMark: string,
	endMark?: string,
): string {
	const start = source.indexOf(startMark);
	expect(start, startMark).toBeGreaterThan(-1);
	if (endMark === undefined) return source.slice(start);
	const end = source.indexOf(endMark);
	expect(end, endMark).toBeGreaterThan(start);
	return source.slice(start, end);
}

function invoke(
	sample: (path: string) => number,
	env: Readonly<Record<string, string | undefined>> = {},
	dockerImpl?: (args: readonly string[]) => DockerCommandResult,
	dockerAvailable = true,
	requiredImageRefs: readonly string[] = [],
) {
	const logs: string[] = [];
	const warnings: string[] = [];
	const docker: string[][] = [];
	ensureReleaseOciDiskHeadroom(
		{ RUNNER_ENVIRONMENT: "self-hosted", ...env },
		"/work",
		{
			sample,
			dockerAvailable,
			writePath: WORKSPACE,
			docker: (args) => {
				docker.push([...args]);
				return (
					dockerImpl?.(args) ?? ok(args[0] === "info" ? `${DOCKER_ROOT}\n` : "")
				);
			},
			log: (message) => {
				logs.push(message);
			},
			warn: (message) => {
				warnings.push(message);
			},
		},
		{ requiredImageRefs },
	);
	return { logs, warnings, docker };
}

function lowThenHigh(): (path: string) => number {
	const seen = new Map<string, number>();
	return (path) => {
		const count = (seen.get(path) ?? 0) + 1;
		seen.set(path, count);
		return count === 1 ? 4 * GIB : 20 * GIB;
	};
}

function taggedImages(): Map<string, string> {
	return new Map([
		["hobo-cli:candidate", "cli"],
		["hobo-mcp:candidate", "mcp"],
		[TOOLCHAIN, "toolchain"],
		["other-job:prepared", "other"],
	]);
}

function trackingDocker(
	images: Map<string, string>,
	options: { dropCandidatesOnBuilderPrune?: boolean } = {},
) {
	return (args: readonly string[]): DockerCommandResult => {
		if (args[0] === "info") return ok(`${DOCKER_ROOT}\n`);
		if (args[0] === "rmi") images.delete(args[1] ?? "");
		if (
			args[0] === "builder" &&
			args[1] === "prune" &&
			options.dropCandidatesOnBuilderPrune === true
		) {
			for (const key of images.keys()) {
				if (key.includes(":candidate")) images.delete(key);
			}
		}
		if (args[0] === "image" && args[1] === "inspect") {
			const ref = args.at(-1) ?? "";
			if (!images.has(ref)) {
				return { status: 1, stdout: "", stderr: `no such image: ${ref}` };
			}
			return ok();
		}
		if (
			args[0] === "image" &&
			args[1] === "prune" &&
			args.some((arg) => arg === "-a" || arg === "--all" || arg === "-af")
		) {
			images.clear();
		}
		return ok();
	};
}

describe("release OCI disk guard", () => {
	it("does not prune when both paths are already at the 12 GiB headroom", () => {
		const images = taggedImages();
		const result = invoke(
			() => 12 * GIB,
			{ CI: "1", GITHUB_ACTIONS: "true" },
			trackingDocker(images),
		);
		expect(commands(result.docker)).toEqual(["info -f {{.DockerRootDir}}"]);
		expect(result.warnings).toEqual([]);
		expect(result.logs.join("\n")).toMatch(/headroom ok/u);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
		expect(images.get(TOOLCHAIN)).toBe("toolchain");
	});

	it("runs only a dangling-image prune when either path is short, then continues once space recovers", () => {
		for (const lowPath of [DOCKER_ROOT, WORKSPACE]) {
			const images = taggedImages();
			const seen = new Map<string, number>();
			const result = invoke(
				(path) => {
					const count = (seen.get(path) ?? 0) + 1;
					seen.set(path, count);
					if (count === 1 && path === lowPath) return 4 * GIB;
					return 20 * GIB;
				},
				{ CI: "1" },
				trackingDocker(images),
			);
			expect(commands(result.docker), lowPath).toEqual(SAFE_PRUNE);
			expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
			expect(images.get("hobo-cli:candidate")).toBe("cli");
			expect(images.get("hobo-mcp:candidate")).toBe("mcp");
			expect(images.get(TOOLCHAIN)).toBe("toolchain");
			expect(images.get("other-job:prepared")).toBe("other");
		}
	});

	it("never builder-prunes, even when no required refs are set", () => {
		const result = invoke(lowThenHigh(), { CI: "1" });
		expect(commands(result.docker)).toEqual(SAFE_PRUNE);
		expect(commands(result.docker).join("\n")).not.toMatch(/builder prune/u);
		const withCaps = invoke(lowThenHigh(), {
			HOBO_RELEASE_BUILDER_CACHE_CAP: "3GB",
			HOBO_CI_WORKER_BUILDER_CACHE_CAP: "9GB",
		});
		expect(commands(withCaps.docker).join("\n")).not.toMatch(/builder prune/u);
	});

	it("throws when space stays below headroom after the safe prune", () => {
		for (const env of [{ CI: "1", GITHUB_ACTIONS: "true" }, {}] as const) {
			const images = taggedImages();
			let returned = false;
			let thrown: unknown;
			try {
				invoke(() => 4 * GIB, env, trackingDocker(images));
				returned = true;
			} catch (error) {
				thrown = error;
			}
			expect(returned).toBe(false);
			expect(thrown).toBeInstanceOf(Error);
			const message = thrown instanceof Error ? thrown.message : "";
			expect(message).toMatch(/dockerRoot=\/var\/lib\/docker/u);
			expect(message).toMatch(/workspace=\/job/u);
			expect(message).toMatch(/available=4294967296 \(4 GiB\)/u);
			expect(message).toMatch(/required headroom 12884901888 \(12 GiB\)/u);
			expect(message).toMatch(/safe prune already ran/u);
			expect(message).toMatch(
				/dangling images only; builder cache and unused volumes were not pruned so candidate tags and other jobs' volumes on the shared daemon could survive/u,
			);
			expect(message).not.toMatch(/builder cache capped at/u);
			expect(message).toMatch(
				/free disk on this runner or run the release OCI job on a runner with enough headroom/u,
			);
			expect(message).toMatch(/do not continue the build/u);
			expect(images.get("hobo-cli:candidate")).toBe("cli");
			expect(images.get(TOOLCHAIN)).toBe("toolchain");
			expect(images.get("other-job:prepared")).toBe("other");
		}
	});

	it("throws when only one path is still short, naming that path", () => {
		for (const lowPath of [DOCKER_ROOT, WORKSPACE]) {
			let message = "";
			expect(() =>
				invoke((path) => (path === lowPath ? 4 * GIB : 20 * GIB), {
					CI: "1",
				}),
			).toThrow(Error);
			try {
				invoke((path) => (path === lowPath ? 4 * GIB : 20 * GIB), {
					GITHUB_ACTIONS: "true",
				});
			} catch (error) {
				message = error instanceof Error ? error.message : "";
			}
			expect(message).toMatch(/release OCI build refused/u);
			expect(message).toMatch(
				lowPath === DOCKER_ROOT
					? /dockerRoot=\/var\/lib\/docker/u
					: /workspace=\/job/u,
			);
			expect(message).not.toMatch(
				lowPath === DOCKER_ROOT
					? /workspace=\/job/u
					: /dockerRoot=\/var\/lib\/docker/u,
			);
		}
	});

	it("rejects an invalid headroom before sampling or pruning", () => {
		for (const junk of ["0", "-1", "1.5", "12GB", "soon", "1e2"]) {
			const docker: string[][] = [];
			expect(
				() =>
					ensureReleaseOciDiskHeadroom(
						{ HOBO_CI_RUNNER_DISK_HEADROOM_GB: junk },
						"/work",
						{
							sample: () => {
								throw new Error("df should not run");
							},
							docker: (args) => {
								docker.push([...args]);
								return ok();
							},
							dockerAvailable: true,
							writePath: WORKSPACE,
							log: () => {},
							warn: () => {},
						},
					),
				junk,
			).toThrow(/invalid HOBO_CI_RUNNER_DISK_HEADROOM_GB/u);
			expect(docker, junk).toEqual([]);
		}
	});

	it("warns and continues when docker is missing or df cannot sample", () => {
		const missing = invoke(
			() => {
				throw new Error("df should not run");
			},
			{ CI: "true" },
			undefined,
			false,
		);
		expect(missing.docker).toEqual([]);
		expect(missing.warnings.join("\n")).toMatch(/docker unavailable/u);

		const unreadable = invoke(() => {
			throw new Error("permission denied");
		});
		expect(commands(unreadable.docker)).toEqual(["info -f {{.DockerRootDir}}"]);
		expect(unreadable.warnings.join("\n")).toMatch(
			/df sample failed path=\/var\/lib\/docker: permission denied/u,
		);
		expect(unreadable.warnings.join("\n")).toMatch(
			/df sample failed path=\/job: permission denied/u,
		);
		expect(unreadable.logs.join("\n")).not.toMatch(/headroom ok/u);
	});

	it("honors a valid HOBO_CI_RUNNER_DISK_HEADROOM_GB override", () => {
		const loose = invoke(() => 2 * GIB, {
			HOBO_CI_RUNNER_DISK_HEADROOM_GB: "1",
		});
		expect(commands(loose.docker)).toEqual(["info -f {{.DockerRootDir}}"]);
		const tight = invoke(lowThenHigh(), {
			HOBO_CI_RUNNER_DISK_HEADROOM_GB: "13",
		});
		expect(commands(tight.docker)).toEqual(SAFE_PRUNE);
	});

	it("skips the headroom check on hosted or unset runners without pruning", () => {
		for (const env of [
			{ RUNNER_ENVIRONMENT: undefined },
			{ RUNNER_ENVIRONMENT: "github-hosted", CI: "1" },
			{ RUNNER_ENVIRONMENT: "", GITHUB_ACTIONS: "true" },
		] as const) {
			const images = taggedImages();
			const result = invoke(() => 4 * GIB, env, trackingDocker(images));
			expect(commands(result.docker), JSON.stringify(env)).toEqual([]);
			expect(result.warnings.join("\n")).toMatch(/not self-hosted/u);
			expect(result.warnings.join("\n")).toMatch(
				/skipping disk headroom check/u,
			);
			expect(images.get("hobo-cli:candidate")).toBe("cli");
			expect(images.get(TOOLCHAIN)).toBe("toolchain");
		}
	});

	it("still refuses an invalid headroom on a hosted runner before skipping", () => {
		const docker: string[][] = [];
		expect(() =>
			ensureReleaseOciDiskHeadroom(
				{
					RUNNER_ENVIRONMENT: "github-hosted",
					HOBO_CI_RUNNER_DISK_HEADROOM_GB: "soon",
				},
				"/work",
				{
					sample: () => {
						throw new Error("df should not run");
					},
					docker: (args) => {
						docker.push([...args]);
						return ok();
					},
					dockerAvailable: true,
					writePath: WORKSPACE,
					log: () => {},
					warn: () => {},
				},
			),
		).toThrow(/invalid HOBO_CI_RUNNER_DISK_HEADROOM_GB/u);
		expect(docker).toEqual([]);
	});

	it("skips builder prune when required candidate tags must survive, then inspects them", () => {
		const images = taggedImages();
		const required = ["hobo-cli:candidate", "hobo-sdk:candidate"];
		images.set("hobo-sdk:candidate", "sdk");
		const result = invoke(
			lowThenHigh(),
			{ CI: "1" },
			trackingDocker(images, { dropCandidatesOnBuilderPrune: true }),
			true,
			required,
		);
		expect(commands(result.docker)).toEqual([
			"info -f {{.DockerRootDir}}",
			"image prune -f",
			"image inspect --format {{.Id}} hobo-cli:candidate",
			"image inspect --format {{.Id}} hobo-sdk:candidate",
		]);
		expect(commands(result.docker).join("\n")).not.toMatch(/builder prune/u);
		expect(result.logs.join("\n")).toMatch(/headroom recovered/u);
		expect(result.logs.join("\n")).toMatch(
			/builder cache and unused volumes left intact so candidate tags and other jobs' volumes on the shared daemon can survive/u,
		);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
		expect(images.get("hobo-sdk:candidate")).toBe("sdk");
		expect(images.get(TOOLCHAIN)).toBe("toolchain");
	});

	it("inspects required tags when headroom is already ok and does not prune", () => {
		const images = taggedImages();
		const result = invoke(
			() => 12 * GIB,
			{ CI: "1" },
			trackingDocker(images),
			true,
			["hobo-mcp:candidate"],
		);
		expect(commands(result.docker)).toEqual([
			"info -f {{.DockerRootDir}}",
			"image inspect --format {{.Id}} hobo-mcp:candidate",
		]);
		expect(result.logs.join("\n")).toMatch(/headroom ok/u);
		expect(images.get("hobo-mcp:candidate")).toBe("mcp");
	});

	it("throws when a required candidate tag is missing after prune even if space recovered", () => {
		const images = taggedImages();
		const docker = trackingDocker(images, {
			dropCandidatesOnBuilderPrune: true,
		});
		const dockerDroppingRequiredCandidateOnImagePrune: typeof docker = (
			args,
		) => {
			if (args[0] === "image" && args[1] === "prune") {
				images.delete("hobo-mcp:candidate");
			}
			return docker(args);
		};
		let returned = false;
		let thrown: unknown;
		try {
			invoke(
				lowThenHigh(),
				{ CI: "1" },
				dockerDroppingRequiredCandidateOnImagePrune,
				true,
				["hobo-mcp:candidate"],
			);
			returned = true;
		} catch (error) {
			thrown = error;
		}
		expect(returned).toBe(false);
		expect(thrown).toBeInstanceOf(Error);
		const message = thrown instanceof Error ? thrown.message : "";
		expect(message).toMatch(
			/required image hobo-mcp:candidate is missing after the disk-headroom prune/u,
		);
		expect(message).toMatch(/no such image: hobo-mcp:candidate/u);
		expect(message).toMatch(/rebuild the candidate/u);
		expect(message).toMatch(/do not continue the build/u);
		expect(message).not.toMatch(/headroom recovered/u);
	});

	it("still refuses a short disk after a no-builder prune that kept required tags", () => {
		const images = taggedImages();
		let message = "";
		try {
			invoke(() => 4 * GIB, { CI: "1" }, trackingDocker(images), true, [
				"hobo-cli:candidate",
			]);
		} catch (error) {
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toMatch(/release OCI build refused/u);
		expect(message).toMatch(/safe prune already ran/u);
		expect(message).toMatch(
			/dangling images only; builder cache and unused volumes were not pruned so candidate tags and other jobs' volumes on the shared daemon could survive/u,
		);
		expect(message).not.toMatch(/builder cache capped at/u);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
	});

	it("fails closed when a previously short path cannot be re-sampled after prune", () => {
		const images = taggedImages();
		const seen = new Map<string, number>();
		let returned = false;
		let thrown: unknown;
		try {
			invoke(
				(path) => {
					const count = (seen.get(path) ?? 0) + 1;
					seen.set(path, count);
					if (count === 1) return 4 * GIB;
					throw new Error("df timeout");
				},
				{ CI: "1" },
				trackingDocker(images),
			);
			returned = true;
		} catch (error) {
			thrown = error;
		}
		expect(returned).toBe(false);
		expect(thrown).toBeInstanceOf(Error);
		const message = thrown instanceof Error ? thrown.message : "";
		expect(message).toMatch(/release OCI build refused/u);
		expect(message).toMatch(/dockerRoot=\/var\/lib\/docker/u);
		expect(message).toMatch(/workspace=\/job/u);
		expect(message).toMatch(/available=4294967296 \(4 GiB\)/u);
		expect(message).toMatch(/do not continue the build/u);
		expect(message).not.toMatch(/headroom recovered/u);
		expect(images.get("hobo-cli:candidate")).toBe("cli");
	});

	it("keeps candidate cleanup unchanged and calls the guard before build and save", () => {
		const source = readFileSync(
			join(root, "scripts/release/build-release-oci-image.mts"),
			"utf8",
		);
		expect(source).toMatch(
			/if\s*\(\s*!options\.keepCandidate[\s\S]*?\)\s*\{[\s\S]*?builder", "prune"/,
		);
		expect(source).not.toMatch(
			/keepCandidate[\s\S]{0,400}builder", "prune"[\s\S]{0,80}\}\s*\}\s*export function buildReleaseImage/s,
		);
		const chain = sourceBetween(
			source,
			"function cleanupReleaseOciBuildChain",
			"export type BuiltReleaseImage",
		);
		expect((chain.match(/builder", "prune"/g) ?? []).length).toBe(1);

		const build = sourceBetween(
			source,
			"export function buildReleaseImage",
			"export function exportReleaseOciLayout",
		);
		expect(build.indexOf("guardReleaseOciDisk(")).toBeGreaterThan(-1);
		expect(build.indexOf("ensureReleaseImageCandidate")).toBeGreaterThan(-1);
		expect(build.indexOf("ensureReleaseImageCandidate")).toBeLessThan(
			build.indexOf("guardReleaseOciDisk("),
		);
		expect(build.indexOf("stageReleaseOciApp(")).toBeGreaterThan(-1);
		expect(build.indexOf("guardReleaseOciDisk(")).toBeLessThan(
			build.indexOf("stageReleaseOciApp("),
		);
		expect(build).toMatch(
			/guardReleaseOciDisk\(\s*staging\.stagingRoot,\s*requiredImageRefs\s*\)/u,
		);
		expect(build).toMatch(/keepCandidate: options\.keepCandidate === true/u);

		const exported = sourceBetween(
			source,
			"export function exportReleaseOciLayout",
			"function main(",
		);
		expect(exported.indexOf("mkdirSync(dir")).toBeGreaterThan(-1);
		expect(exported.indexOf("guardReleaseOciDisk(")).toBeGreaterThan(-1);
		expect(exported.indexOf('["save"')).toBeGreaterThan(-1);
		expect(exported.indexOf("mkdirSync(dir")).toBeLessThan(
			exported.indexOf("guardReleaseOciDisk("),
		);
		expect(exported.indexOf("guardReleaseOciDisk(")).toBeLessThan(
			exported.indexOf('["save"'),
		);
		expect(exported).toMatch(
			/guardReleaseOciDisk\(\s*dir,\s*\[\s*localTag\s*\]/u,
		);

		const main = sourceBetween(source, "function main(");
		const cleanupOnly = main.indexOf("if (cleanupOnly)");
		const buildCall = main.indexOf("buildReleaseImage({");
		expect(cleanupOnly).toBeGreaterThan(-1);
		expect(buildCall).toBeGreaterThan(cleanupOnly);
		const cleanupBranch = main.slice(cleanupOnly, buildCall);
		expect(cleanupBranch).toContain("cleanupReleaseOciBuildChain");
		expect(cleanupBranch).not.toContain("guardReleaseOciDisk");

		const service = readFileSync(
			join(root, "scripts/release/push-release-service-image.mts"),
			"utf8",
		);
		expect(service).toMatch(
			/import \{[\s\S]*?guardReleaseOciDisk,[\s\S]*?\} from "\.\/build-release-oci-image\.mts"/u,
		);
		const built = sourceBetween(
			service,
			"export function buildServiceImage",
			"async function main(",
		);
		expect(built.indexOf("guardReleaseOciDisk(")).toBeGreaterThan(-1);
		expect(built.indexOf("serviceImageBuildArgs(")).toBeGreaterThan(-1);
		expect(built.indexOf("guardReleaseOciDisk(")).toBeLessThan(
			built.indexOf("serviceImageBuildArgs("),
		);
		expect(built).toMatch(/guardReleaseOciDisk\(\s*staging\.stagingRoot\s*\)/u);

		const guard = readFileSync(
			join(root, "scripts/lib/release-oci-disk-guard.mts"),
			"utf8",
		);
		expect(guard).toMatch(
			/runnerDiskHeadroomBytes\(\s*env\.HOBO_CI_RUNNER_DISK_HEADROOM_GB\s*,?\s*\)/u,
		);
		expect(guard).not.toMatch(/"builder",\s*"prune"/u);
		expect(guard).not.toMatch(/keep-storage/u);
		expect(guard).toMatch(/"image",\s*"prune",\s*"-f"/u);
		expect(guard).not.toMatch(/"volume",\s*"prune"/u);
		expect(guard).not.toMatch(/until=24h/u);
		expect(guard).not.toMatch(/"rmi"/u);
		expect(guard).not.toMatch(/--all/u);
		expect(guard).not.toMatch(/"-a"/u);
		expect(guard).not.toMatch(/HOBO_RELEASE_[A-Z0-9_]*HEADROOM/u);
	});

	it("wires runner.environment into every release step that runs the disk guard", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/release-hobo.yml"),
			"utf8",
		);
		const jobs = [
			"release-contract",
			"release-oci-build-tag",
			"release-oci-build-cli",
			"release-oci-build-mcp",
			"release-publish",
			"release-service-images",
		];
		const runnerEnv =
			/RUNNER_ENVIRONMENT:\s*\$\{\{\s*runner\.environment\s*\}\}/u;
		for (const job of jobs) {
			const header = workflow.match(
				new RegExp(`  ${job}:\\n[\\s\\S]*?\\n    steps:\\n`, "u"),
			);
			expect(header?.[0] ?? "", job).not.toMatch(runnerEnv);
		}
		const jobStart = /^  ([A-Za-z0-9_-]+):\s*$/u;
		const stepStart = /^      - name:/u;
		const scripts = [
			"scripts/release/build-release-oci-image.mts",
			"scripts/release/release-oci-handoff.mts",
			"scripts/release/push-release-ghcr-images.mts",
			"scripts/release/push-release-service-image.mts",
		];
		let inJobs = false;
		let currentJob = "";
		let step = "";
		for (const line of workflow.split("\n")) {
			if (/^jobs:\s*$/u.test(line)) {
				inJobs = true;
				continue;
			}
			if (!inJobs) continue;
			const header = jobStart.exec(line);
			if (header) {
				currentJob = header[1] ?? "";
				step = "";
				continue;
			}
			if (stepStart.test(line)) step = `${line}\n`;
			else step += `${line}\n`;
			if (!scripts.some((script) => line.includes(script))) continue;
			if (/^\s+-\s+["']/u.test(line)) continue;
			if (line.includes("--cleanup-only")) continue;
			expect(jobs, line.trim()).toContain(currentJob);
			expect(step, line.trim()).toMatch(runnerEnv);
		}
	});
});
