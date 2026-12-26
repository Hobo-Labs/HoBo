import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "@hobo/repo-root";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildControllerReleases,
	CONTROLLER_RELEASE_ENTRIES,
	controllerReleaseIndex,
} from "../scripts/controller-release.mts";
import { SELF_CHECK_ARGUMENT } from "../src/isolated-worker/self-update.js";
import { releaseEntryPath } from "../src/runner-controller-process.js";

const PACKAGE = join(import.meta.dirname, "..");
const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

describe("controller releases", { timeout: 120_000 }, () => {
	it("bundles each controller entry into one self-contained file, named by its digest", async () => {
		const releases = await buildControllerReleases({
			packageRoot: PACKAGE,
			entries: CONTROLLER_RELEASE_ENTRIES,
		});
		expect(releases.map((release) => release.artifactName)).toEqual([
			"hobo-ci-worker-release",
		]);
		for (const release of releases) {
			const hex = createHash("sha256").update(release.bytes).digest("hex");
			expect(release.digest).toBe(`sha256:${hex}`);
			expect(release.fileName).toBe(`${hex}.mjs`);
			const text = new TextDecoder().decode(release.bytes);
			// Nothing outside Node itself is imported: no workspace package,
			// no relative path, no npm dependency.
			const imports = [
				...text.matchAll(/^import[^"'\n]*["']([^"']+)["']/gmu),
			].map((match) => match[1] ?? "");
			expect(imports.filter((name) => !name.startsWith("node:"))).toEqual([]);
			// No bundled module's "run me directly" guard is live: only the
			// release's own entry runs (not the relay, ops CLI or bootstrap).
			expect(text).not.toMatch(
				/import\.meta\.url === pathToFileURL\d*\((?:entry\d*|process\.argv\[1\])\)\.href/u,
			);
		}
		const worker = releases[0];
		if (!worker) throw new Error("no worker release");
		const dir = await mkdtemp(join(tmpdir(), "hobo-ci-controller-release-"));
		dirs.push(dir);
		const staged = join(dir, "controller-releases", worker.fileName);
		await mkdir(join(dir, "controller-releases"));
		await writeFile(staged, worker.bytes);
		const selfCheck = (env: Record<string, string>) =>
			spawnSync(process.execPath, [staged, SELF_CHECK_ARGUMENT], {
				cwd: dir,
				env: { PATH: process.env.PATH, HOME: dir, ...env },
				encoding: "utf8",
				timeout: 60_000,
			});
		const started = selfCheck({ HOBO_CI_DEPS_ROOT: repoRoot(import.meta.url) });
		expect(started.status, started.stderr).toBe(0);
		expect(started.stderr).toContain('"event":"hobo_ci_self_check_passed"');
		const unplaced = selfCheck({});
		expect(unplaced.status).not.toBe(0);
		expect(unplaced.stderr).toContain("HOBO_CI_DEPS_ROOT must be set");
		const stale = join(dir, "stale-checkout");
		await mkdir(join(stale, ".hobo"), { recursive: true });
		const committed = JSON.parse(
			await readFile(join(repoRoot(import.meta.url), ".hobo/ci.json"), "utf8"),
		);
		for (const [document, problem] of [
			[undefined, "missing box routing policy"],
			[{}, "missing runnerRouting"],
			[{ runnerRouting: { future: true } }, "invalid runnerRouting"],
			[
				{
					runnerRouting: committed.runnerRouting,
					environments: { ci: { policy: { providers: [{}] } } },
				},
				"invalid provider",
			],
		] as const) {
			if (document)
				await writeFile(join(stale, ".hobo/ci.json"), JSON.stringify(document));
			const refused = selfCheck({ HOBO_CI_DEPS_ROOT: stale });
			expect(refused.status, problem).not.toBe(0);
			expect(refused.stderr).toContain(problem);
			expect(refused.stderr).toContain(
				`the checkout HOBO_CI_DEPS_ROOT names (${stale}), which neither it nor HoBo CD updates: update that checkout`,
			);
		}
		expect(
			controllerReleaseIndex(worker, {
				version: "release-20261113100000-v0123456789ab",
				baseUrl: "https://releases.hobo.test/hobo-ci",
			}).items,
		).toEqual([
			{
				version: "release-20261113100000-v0123456789ab",
				url: `https://releases.hobo.test/hobo-ci/${worker.fileName}`,
				digest: worker.digest,
				size: worker.bytes.byteLength,
				mediaType: "text/javascript",
			},
		]);
	});

	it("refuses to guess a path from a release file's place", () => {
		const input = { name: "HOBO_CI_DEPS_ROOT", fallback: () => "/checkout" };
		expect(() =>
			releaseEntryPath({ ...input, env: {}, release: true }),
		).toThrow(
			/^HOBO_CI_DEPS_ROOT must be set: this controller runs as a release/u,
		);
		expect(
			releaseEntryPath({
				...input,
				env: { HOBO_CI_DEPS_ROOT: "/srv/hobo" },
				release: true,
			}),
		).toBe("/srv/hobo");
		expect(releaseEntryPath({ ...input, env: {}, release: false })).toBe(
			"/checkout",
		);
	});
});
