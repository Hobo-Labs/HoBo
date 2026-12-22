import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoPath } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";
import {
	miseLockSidecarProblems,
	type RunnerBuildSources,
	readMiseLockSidecars,
	readRunnerBuildSources,
	runnerBuildReadProblems,
} from "../../../../../../scripts/lib/ci-runner-build-reads.mts";
import {
	CI_RUNNER_BUILD_SCRIPT,
	CI_RUNNER_IMAGE_VERSION_INPUTS,
	MISE_LOCK,
} from "../../../../../../scripts/lib/ci-runner-contract.mts";

const root = repoPath(import.meta.url, ".");

describe("runner image version coverage", () => {
	it("commits only lock sidecars whose content mise.lock determines", () => {
		const lock = readFileSync(join(root, MISE_LOCK), "utf8");
		const sidecars = readMiseLockSidecars(root);
		expect(sidecars.size).toBeGreaterThan(0);
		expect(miseLockSidecarProblems(lock, sidecars)).toEqual([]);

		const aubeLock = [...sidecars.keys()].find((path) =>
			path.endsWith("/aube-lock.yaml"),
		);
		if (aubeLock === undefined) throw new Error("no aube-lock.yaml sidecar");
		const problemsWith = (path: string) =>
			miseLockSidecarProblems(
				lock,
				new Map([...sidecars, [path, Buffer.from("changed")]]),
			).join();
		expect(problemsWith(aubeLock)).toContain("its digest is not the one");
		for (const extra of [
			join(dirname(aubeLock), ".npmrc"),
			".mise/locks/unlocked/1.0.0/aube-lock.yaml",
		])
			expect(problemsWith(extra)).toContain(extra);
	});

	it("accounts for every file the image build reads", () => {
		expect(runnerBuildReadProblems(readRunnerBuildSources(root))).toEqual([]);
	});

	it("reports a build read that the image version does not cover", () => {
		const sources = readRunnerBuildSources(root);
		const context = dirname(CI_RUNNER_BUILD_SCRIPT);
		const problemsWith = (change: Partial<RunnerBuildSources>) =>
			runnerBuildReadProblems({ ...sources, ...change }).map(
				(problem) => problem.split(": ")[0],
			);
		for (const input of CI_RUNNER_IMAGE_VERSION_INPUTS)
			expect(
				problemsWith({
					versionInputs: sources.versionInputs.filter((rel) => rel !== input),
				}),
				input,
			).toEqual([input]);
		for (const [instruction, source] of [
			["COPY motd.txt /etc/motd", `${context}/motd.txt`],
			["COPY --chown=1:1 a.txt \\\n  b.txt /etc/", `${context}/a.txt`],
			['ADD ["motd.txt", "/etc/motd"]', `${context}/motd.txt`],
			["COPY . /src", context],
			["RUN --mount=type=bind,source=x.sh,target=/x /x", `${context}/x.sh`],
		] as const)
			expect(
				problemsWith({ dockerfile: `${sources.dockerfile}\n${instruction}\n` }),
				instruction,
			).toContain(source);
		for (const [command, source] of [
			['cp "${runner_ctx}/motd.txt" x', `${context}/motd.txt`],
			["node scripts/ci/new-step.mts", "scripts/ci/new-step.mts"],
			["cat package.json", "package.json"],
			['docker build "${root}"', "."],
			['cd "${runner_ctx}"', context],
			["tar -cf - scripts/lib/*.mts", "scripts/lib/*.mts"],
		] as const)
			expect(
				problemsWith({ buildScript: `${sources.buildScript}\n${command}\n` }),
				command,
			).toEqual([source]);
		for (const implicit of [
			"mise.local.toml",
			".tool-versions",
			`${context}/base/Dockerfile.dockerignore`,
		])
			expect(
				problemsWith({ trackedFiles: [...sources.trackedFiles, implicit] }),
			).toEqual([implicit]);
		expect(
			problemsWith({
				dockerfile: sources.dockerfile.replace(/^COPY base\/mise .*$/mu, ""),
				buildScript: sources.buildScript.replaceAll("${staged_mise}", ""),
			}),
		).toEqual([`${context}/base/mise`]);
	});
});
