import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	globSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "..", "..");
const actionPath = ".github/actions/pnpm-store/action.yml";
const action = readFileSync(join(root, actionPath), "utf8");

function useStore(env: Record<string, string>) {
	const script = action.split(/^\s+run: \|\n/mu)[1];
	assert.ok(script);
	const directory = mkdtempSync(join(tmpdir(), "hobo-pnpm-store-action-"));
	try {
		const githubEnv = join(directory, "env");
		writeFileSync(githubEnv, "");
		const log = execFileSync("bash", ["-c", script], {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin", GITHUB_ENV: githubEnv, ...env },
		});
		return { githubEnv: readFileSync(githubEnv, "utf8"), log };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("pnpm store action", () => {
	it("installs with hardlinks from a host-mounted store", () => {
		assert.equal(
			useStore({
				HOBO_CI_PNPM_STORE_MOUNTED: "1",
				pnpm_config_store_dir: "/pnpm-store",
			}).githubEnv,
			"pnpm_config_package_import_method=hardlink\npnpm_config_store_dir=/pnpm-store\n",
		);
	});

	it("leaves an ARC node's store to the installer", () => {
		const { githubEnv, log } = useStore({
			HOBO_CI_PNPM_STORE_DIR: "/pnpm-store",
		});
		assert.equal(githubEnv, "");
		assert.doesNotMatch(log, /::warning/u);
	});

	it("warns on a self-hosted runner that has no shared store", () => {
		const { githubEnv, log } = useStore({});
		assert.equal(githubEnv, "");
		assert.match(log, /::warning title=hobo-ci-cold-pnpm-store::/u);
		assert.match(action, /if: runner\.environment == 'self-hosted'/u);
	});

	it("keeps package archives out of the Actions cache", () => {
		const files = globSync(
			[".github/workflows/*.yml", ".github/actions/*/action.yml"],
			{ cwd: root },
		);
		assert.ok(files.includes(actionPath));
		for (const file of files) {
			const text = readFileSync(join(root, file), "utf8");
			assert.doesNotMatch(
				text,
				/pnpm-store-\$|hobo-small-v|cache: pnpm/u,
				file,
			);
		}
	});
});
