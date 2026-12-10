import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
	createReadStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");
const LIB = join(REPO_ROOT, ".cursor/lib/t3-install-runtime.sh");

const T3_VERSION = "0.1.15";
const SHA_X64 =
	"ea80913cdfb6c823614cac110dc86b32dc7a9fb3369cedacea029ef08414e7a4";
const SHA_ARM64 =
	"e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015";

function runtimeKey(): "linux-x64" | "linux-arm64" {
	return process.arch === "arm64" ? "linux-arm64" : "linux-x64";
}

function runtimeSha(): string {
	return runtimeKey() === "linux-x64" ? SHA_X64 : SHA_ARM64;
}

function bashLib(
	script: string,
	env: Record<string, string> = {},
): ReturnType<typeof spawnSync> {
	return spawnSync("bash", ["-c", script], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ""}`,
			...env,
		},
	});
}

function makeHome(): { home: string; cleanup: () => void } {
	const home = mkdtempSync(join(tmpdir(), "cursor-install-t3-"));
	return {
		home,
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	};
}

function vendorArchivePath(home: string): string {
	const key = runtimeKey();
	return join(
		home,
		"vendor-cache",
		`v${T3_VERSION}`,
		`t3-${T3_VERSION}-${key}.tar.gz`,
	);
}

async function sha256File(path: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		createReadStream(path)
			.on("data", (chunk) => hash.update(chunk))
			.on("end", () => resolve(hash.digest("hex")))
			.on("error", reject);
	});
}

let cachedReleaseArchive: string | undefined;

async function ensureReleaseArchive(): Promise<string> {
	if (cachedReleaseArchive && existsSync(cachedReleaseArchive)) {
		return cachedReleaseArchive;
	}
	const dir = mkdtempSync(join(tmpdir(), "t3-release-"));
	const dest = join(dir, `t3-${T3_VERSION}-${runtimeKey()}.tar.gz`);
	const url = `https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/t3-${T3_VERSION}-${runtimeKey()}.tar.gz`;
	const res = spawnSync(
		"curl",
		["-fsSL", "-o", dest, url],
		{ encoding: "utf8" },
	);
	assert.equal(res.status, 0, `curl release archive: ${res.stderr}`);
	assert.equal(await sha256File(dest), runtimeSha());
	cachedReleaseArchive = dest;
	return dest;
}

describe("cursor install T3 bootstrap", () => {
	it("image-build path fails when the prefetched tarball is missing", () => {
		const { home, cleanup } = makeHome();
		try {
			const res = bashLib(
				`set -euo pipefail
source "${LIB}"
install_t3_image_build`,
				{
					HOME: home,
					HOBO_CURSOR_T3_BOT_STORE: join(home, "no-bot-store"),
				},
			);
			assert.notEqual(res.status, 0);
			assert.match(res.stderr ?? "", /prefetched T3 runtime tarball missing/);
		} finally {
			cleanup();
		}
	});

	it("image-build path fails on sha256 mismatch", async () => {
		const { home, cleanup } = makeHome();
		try {
			const archive = vendorArchivePath(home);
			mkdirSync(join(archive, ".."), { recursive: true });
			writeFileSync(archive, "not-a-t3-runtime");
			const res = bashLib(
				`set -euo pipefail
source "${LIB}"
install_t3_image_build`,
				{
					HOME: home,
					HOBO_CURSOR_T3_BOT_STORE: join(home, "no-bot-store"),
				},
			);
			assert.notEqual(res.status, 0);
			assert.match(
				res.stderr ?? res.stdout ?? "",
				/FAILED|sha256sum|image-build/,
			);
		} finally {
			cleanup();
		}
	});

	it("image-build path seeds runtime and logs skip when tarball is valid", async () => {
		const { home, cleanup } = makeHome();
		try {
			const release = await ensureReleaseArchive();
			const archive = vendorArchivePath(home);
			mkdirSync(join(archive, ".."), { recursive: true });
			writeFileSync(archive, readFileSync(release));
			const res = bashLib(
				`set -euo pipefail
source "${LIB}"
install_t3_image_build`,
				{
					HOME: home,
					HOBO_CURSOR_T3_BOT_STORE: join(home, "no-bot-store"),
					PATH: `/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ""}`,
				},
			);
			assert.equal(
				res.status,
				0,
				`install_t3_image_build failed: ${res.stderr}\n${res.stdout}`,
			);
			assert.match(
				res.stdout ?? "",
				/skipping t3-babysit bootstrap/,
			);
			const runtimeBin = join(
				home,
				".t3/runtime/versions",
				T3_VERSION,
				"t3",
			);
			assert.ok(existsSync(runtimeBin));
		} finally {
			cleanup();
		}
	});

	it("store mounted fails when bootstrap is missing", () => {
		const { home, cleanup } = makeHome();
		try {
			const store = join(home, "t3-babysit");
			mkdirSync(store, { recursive: true });
			const res = bashLib(
				`set -euo pipefail
source "${LIB}"
assert_t3_bootstrap_ready_or_exit`,
				{
					HOME: home,
					HOBO_CURSOR_T3_BOT_STORE: store,
				},
			);
			assert.equal(res.status, 1);
			assert.match(res.stderr ?? "", /bootstrap is missing or not executable/);
		} finally {
			cleanup();
		}
	});

	it("store mounted fails when bootstrap exits non-zero", () => {
		const { home, cleanup } = makeHome();
		try {
			const store = join(home, "t3-babysit");
			mkdirSync(store, { recursive: true });
			writeFileSync(
				join(store, "bootstrap.sh"),
				"#!/usr/bin/env bash\nexit 42\n",
				{ mode: 0o755 },
			);
			const res = bashLib(
				`set -euo pipefail
source "${LIB}"
run_t3_cursor_install_phase`,
				{
					HOME: home,
					HOBO_CURSOR_T3_BOT_STORE: store,
				},
			);
			assert.equal(res.status, 1);
			assert.match(res.stderr ?? "", /bootstrap failed/);
		} finally {
			cleanup();
		}
	});
});