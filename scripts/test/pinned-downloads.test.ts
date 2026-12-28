import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	exempt,
	pinnedDownloadFindings,
	trackedPinnedDownloadFindings,
} from "../checks/pinned-downloads.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import { REPO_ROOT } from "./support/pins-support.ts";

readsLiveTree(
	"**/*.{sh,bash,ts,mts,cts,tsx,js,mjs,cjs,yml,yaml}",
	"**/*Dockerfile*",
);

const FIXTURES = join(REPO_ROOT, "scripts/test/fixtures/pinned-downloads");

const REFUSED = {
	"pipe-to-shell.Dockerfile": [2],
	"download-then-extract.sh": [3],
	"workflow-download-then-chmod.yml": [6],
	"fetch-then-chmod.ts": [4],
	"spawned-curl-then-unzip.ts": [4],
	"verified-pipe-still-refused.sh": [3],
} as const satisfies Readonly<Record<string, readonly number[]>>;

const ACCEPTED = [
	"pinned.Dockerfile",
	"fetch-pinned.ts",
	"probe-and-data.sh",
	"fetch-json.ts",
] as const;

function scannedPath(name: string): string {
	const dockerfile = /^(.+)\.Dockerfile$/u.exec(name);
	return dockerfile ? `fixture/Dockerfile.${dockerfile[1]}` : `fixture/${name}`;
}

function findings(name: string) {
	const text = readFileSync(join(FIXTURES, `${name}.fixture`), "utf8");
	return pinnedDownloadFindings(scannedPath(name), text);
}

describe("pinned downloads rule", () => {
	it("covers every fixture", () => {
		const names = readdirSync(FIXTURES).map((file) =>
			file.replace(/\.fixture$/u, ""),
		);
		assert.deepEqual(
			names.sort(),
			[...Object.keys(REFUSED), ...ACCEPTED].sort(),
		);
	});

	for (const [name, lines] of Object.entries(REFUSED)) {
		it(`refuses ${name}`, () => {
			assert.deepEqual(
				findings(name).map((finding) => finding.line),
				lines,
			);
		});
	}

	for (const name of ACCEPTED) {
		it(`accepts ${name}`, () => {
			assert.deepEqual(findings(name), []);
		});
	}

	it("does not scan its own fixtures", () => {
		assert.equal(
			exempt("scripts/test/fixtures/pinned-downloads/x.sh.fixture"),
			true,
		);
		assert.equal(exempt("scripts/install.sh"), false);
		assert.equal(exempt(".devcontainer/Dockerfile"), false);
	});

	it("finds no unpinned download in the tracked tree", () => {
		assert.deepEqual(trackedPinnedDownloadFindings(false), []);
	});
});
