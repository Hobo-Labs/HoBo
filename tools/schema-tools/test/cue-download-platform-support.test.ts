import { readFileSync } from "node:fs";
import { CUE_VERSION, repoPath } from "@hobo/repo-root";
import { describe, expect, it } from "vitest";

import { cueArchiveName, pinnedCueArchiveDigest } from "../src/cue.js";

const MISE_LOCK = readFileSync(repoPath(import.meta.url, "mise.lock"), "utf8");

describe("hosts the download supports", () => {
	for (const [platform, expected] of [
		["linux", "linux"],
		["darwin", "darwin"],
		["win32", "windows"],
	] as const) {
		it(`accepts ${platform}`, () => {
			expect(cueArchiveName(platform, "x64")).toBe(
				`cue_${CUE_VERSION}_${expected}_amd64.${platform === "win32" ? "zip" : "tar.gz"}`,
			);
		});
	}

	for (const [arch, expected] of [
		["x64", "amd64"],
		["arm64", "arm64"],
	] as const) {
		it(`accepts ${arch}`, () => {
			expect(cueArchiveName("linux", arch)).toBe(
				`cue_${CUE_VERSION}_linux_${expected}.tar.gz`,
			);
		});
	}
});

describe("hosts the download refuses", () => {
	it("refuses and names an unsupported platform", () => {
		expect(() => cueArchiveName("sunos", "x64")).toThrow(
			/unsupported platform for CUE download: sunos/,
		);
		expect(() => cueArchiveName("aix", "x64")).toThrow(/aix/);
	});

	it("refuses and names an unsupported architecture", () => {
		expect(() => cueArchiveName("linux", "s390x")).toThrow(
			/unsupported architecture for CUE download: s390x/,
		);
		expect(() => cueArchiveName("linux", "ppc64")).toThrow(/ppc64/);
	});

	it("checks the platform before the architecture", () => {
		expect(() => cueArchiveName("sunos", "s390x")).toThrow(
			/unsupported platform/,
		);
	});
});

describe("the pinned archive digest", () => {
	for (const [platform, cpu] of [
		["linux", "x64"],
		["linux", "arm64"],
		["darwin", "x64"],
		["darwin", "arm64"],
		["win32", "x64"],
	] as const) {
		it(`comes from mise.lock for ${platform} ${cpu}`, () => {
			expect(
				pinnedCueArchiveDigest(MISE_LOCK, cueArchiveName(platform, cpu)),
			).toMatch(/^[0-9a-f]{64}$/u);
		});
	}

	it("refuses an entry that names the archive without its sha256", () => {
		const archive = cueArchiveName("linux", "x64");
		const lock = `[tools.cue."platforms.linux-x64"]\nurl = "https://github.com/cue-lang/cue/releases/download/${CUE_VERSION}/${archive}"`;
		expect(() => pinnedCueArchiveDigest(lock, archive)).toThrow(
			/pins no sha256/u,
		);
	});

	it("refuses an archive mise.lock does not pin", () => {
		expect(() =>
			pinnedCueArchiveDigest(MISE_LOCK, cueArchiveName("win32", "arm64")),
		).toThrow(/pins no sha256/u);
	});

	it("reads the checksum of the entry whose url names the archive", () => {
		const lock = [
			'[tools.cue."platforms.linux-x64"]',
			`checksum = "sha256:${"a".repeat(64)}"`,
			`url = "https://github.com/cue-lang/cue/releases/download/${CUE_VERSION}/cue_${CUE_VERSION}_linux_arm64.tar.gz"`,
			"",
			'[tools.cue."platforms.linux-arm64"]',
			`checksum = "sha256:${"b".repeat(64)}"`,
			`url = "https://github.com/cue-lang/cue/releases/download/${CUE_VERSION}/cue_${CUE_VERSION}_linux_amd64.tar.gz"`,
		].join("\n");
		expect(pinnedCueArchiveDigest(lock, cueArchiveName("linux", "x64"))).toBe(
			"b".repeat(64),
		);
	});
});
