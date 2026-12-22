import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repoPath } from "@hobo/repo-root";
import { describe, it } from "vitest";
import {
	CI_RUNNER_BASE_DOCKERFILE,
	CI_RUNNER_BUILD_SCRIPT,
	CI_RUNNER_IMAGE_VERSION_INPUTS,
	CI_RUNNER_MISE_VERSION,
} from "../../../../../../scripts/lib/ci-runner-contract.mts";

const repo = repoPath(import.meta.url, ".");
const pinned = readFileSync(join(repo, CI_RUNNER_MISE_VERSION), "utf8").trim();
const INSTALLER_PIN =
	".github/actions/ci-runner-preflight/mise-installer.sha256";

const fakeMise = (version: string) => `#!/bin/sh
for directory in "$MISE_DATA_DIR" "$MISE_STATE_DIR" "$MISE_CACHE_DIR"; do
  case "$directory" in "$TMPDIR"/hobo-runner-image-mise.*) ;; *) owner=host ;; esac
done
printf '%s %s dirs=%s\\n' '${version}' "$*" "\${owner:-build}" >> "$BUILD_LOG"
case "$1" in
  --version) echo '${version} linux-x64' ;;
esac
`;

const fakeInstaller = (version: string) => `#!/bin/sh
cat > "$MISE_INSTALL_PATH" <<'MISE'
${fakeMise(version)}MISE
chmod +x "$MISE_INSTALL_PATH"
`;

function runBuild(
	options: {
		hostMise?: string;
		installerProvides?: string;
		tamperInstaller?: boolean;
		env?: Readonly<Record<string, string>>;
	} = {},
) {
	const root = mkdtempSync(join(tmpdir(), "hobo-runner-build-"));
	try {
		const checkout = join(root, "checkout");
		const bin = join(root, "bin");
		const temp = join(root, "tmp");
		for (const directory of [bin, temp, join(root, "home")])
			mkdirSync(directory);
		for (const path of [
			...CI_RUNNER_IMAGE_VERSION_INPUTS,
			"scripts/ci/runner-image-version.mts",
			"scripts/lib/mise-path.sh",
			"package.json",
		]) {
			mkdirSync(dirname(join(checkout, path)), { recursive: true });
			copyFileSync(join(repo, path), join(checkout, path));
		}
		for (const script of ["runner-verify-base-digest", "runner-image-gc"])
			writeFileSync(join(checkout, `scripts/ci/${script}.mts`), "");
		const installer = join(root, "installer.sh");
		const body = fakeInstaller(options.installerProvides ?? pinned);
		writeFileSync(installer, options.tamperInstaller ? `${body}\n` : body);
		mkdirSync(dirname(join(checkout, INSTALLER_PIN)), { recursive: true });
		writeFileSync(
			join(checkout, INSTALLER_PIN),
			`${createHash("sha256").update(body).digest("hex")}  mise-v${pinned}-install.sh\n`,
		);
		const executable = (name: string, text: string) =>
			writeFileSync(join(bin, name), text, { mode: 0o755 });
		const hostMise = fakeMise(options.hostMise ?? "2026.10.18");
		executable("mise", hostMise);
		executable(
			"curl",
			`#!/bin/sh
for argument; do
  [ "$previous" = -o ] && out="$argument"
  previous="$argument"
done
printf 'curl %s\\n' "$argument" >> "$BUILD_LOG"
cp "$INSTALLER" "$out"
`,
		);
		executable(
			"docker",
			`#!/bin/sh
case "$1" in
  image) exit 1 ;;
  build) cp "$STAGED_MISE" "$BAKED_MISE"; exit 1 ;;
esac
`,
		);
		const log = join(root, "log");
		writeFileSync(log, "");
		const baked = join(root, "baked");
		const result = spawnSync("bash", [CI_RUNNER_BUILD_SCRIPT], {
			cwd: checkout,
			encoding: "utf8",
			env: {
				PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
				HOME: join(root, "home"),
				TMPDIR: temp,
				MISE_INSTALL_ATTEMPTS: "1",
				BUILD_LOG: log,
				INSTALLER: installer,
				STAGED_MISE: join(checkout, dirname(CI_RUNNER_BASE_DOCKERFILE), "mise"),
				BAKED_MISE: baked,
				...options.env,
			},
		});
		return {
			stderr: result.stderr,
			status: result.status,
			calls: readFileSync(log, "utf8").trim().split("\n"),
			baked: existsSync(baked) ? readFileSync(baked, "utf8") : undefined,
			hostMiseKept: readFileSync(join(bin, "mise"), "utf8") === hostMise,
			leftovers: readdirSync(temp),
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const downloads = (calls: readonly string[]) =>
	calls.filter((call) => call.startsWith("curl "));

describe("runner image build on a host with another mise", () => {
	it("bakes the pinned mise and leaves the host's mise and tools alone", () => {
		const build = runBuild();
		assert.equal(build.baked, fakeMise(pinned), build.stderr);
		assert.deepEqual(downloads(build.calls), [
			`curl https://mise.jdx.dev/v${pinned}/install.sh`,
		]);
		assert.deepEqual(
			build.calls.filter((call) => call.startsWith("2026.10.18 ")),
			["2026.10.18 --version dirs=host"],
		);
		for (const call of ["trust ./mise.toml", "install --locked"])
			assert.ok(build.calls.includes(`${pinned} ${call} dirs=build`), call);
		assert.ok(build.hostMiseKept);
		assert.deepEqual(build.leftovers, []);
	});

	it("downloads nothing when the host already has the pinned mise", () => {
		const build = runBuild({ hostMise: pinned });
		assert.equal(build.baked, fakeMise(pinned), build.stderr);
		assert.deepEqual(downloads(build.calls), []);
		assert.ok(build.calls.includes(`${pinned} install --locked dirs=host`));
	});

	it("refuses an installer that is not the pinned one, and one that installs another version", () => {
		for (const [options, message] of [
			[{ tamperInstaller: true }, /mise: install failed/u],
			[{ installerProvides: "2026.11.1" }, /did not provide mise/u],
		] as const) {
			const build = runBuild(options);
			assert.equal(build.status, 1);
			assert.match(build.stderr, message);
			assert.equal(build.baked, undefined);
			assert.deepEqual(build.leftovers, []);
		}
	});

	it("installs nothing on a release path", () => {
		for (const env of [
			{ HOBO_RELEASE_VERSION: "0.0.0-alpha.1" },
			{ GITHUB_REF: "refs/tags/cli-v1" },
			{ HOBO_CI_WORKER_IMAGE_REF: "ghcr.io/o/r/hobo-ci-worker@sha256:0" },
		]) {
			const build = runBuild({ env });
			assert.equal(build.status, 1);
			assert.match(build.stderr, /no runtime curl install in release path/u);
			assert.deepEqual(downloads(build.calls), []);
			assert.equal(build.baked, undefined);
		}
	});
});
