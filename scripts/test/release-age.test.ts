import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AdvisoryIo } from "../ci/dependency-advisories.mts";
import {
	type AgeException,
	agedExceptions,
	checkReleaseAge,
	readAgeExceptions,
} from "../ci/release-age.mts";
import { parseLockfile } from "../lib/pnpm-lockfile.mts";

const cue = process.env.HOBO_CUE_BIN || "cue";
const NOW = Date.parse("2026-12-23T20:00:00Z");
const PUBLISHED = new Map([
	["@scope/old", new Map([["1.0.0", "2026-01-01T00:00:00.000Z"]])],
	[
		"week",
		new Map([
			["1.0.0", "2026-12-16T20:00:00.000Z"],
			["1.0.1", "2026-12-16T20:00:00.001Z"],
		]),
	],
	["young", new Map([["2.0.0", "2026-12-22T00:00:00.000Z"]])],
]);
const REGISTRY = "{integrity: sha512-AAAA==}";

function lockfile(
	...packages: readonly (string | readonly [string, string])[]
): string {
	return [
		"lockfileVersion: '9.0'",
		"",
		"packages:",
		...packages
			.map((entry) =>
				Array.isArray(entry) ? entry : ([entry, REGISTRY] as const),
			)
			.flatMap(([key, resolution]) => [
				"",
				`  '${key}':`,
				`    resolution: ${resolution}`,
			]),
		"",
	].join("\n");
}

function registry(status = 200) {
	const asked: string[] = [];
	const io: AdvisoryIo = {
		wait: () => Promise.resolve(),
		fetch: (url) => {
			const name = decodeURIComponent(new URL(String(url)).pathname.slice(1));
			asked.push(name);
			if (status !== 200) return Promise.resolve(new Response("", { status }));
			const time = PUBLISHED.get(name);
			return Promise.resolve(
				time
					? Response.json({ time: Object.fromEntries(time) })
					: new Response("", { status: 404 }),
			);
		},
	};
	return { io, asked };
}

const exception = (name: string, version: string): AgeException => ({
	package: name,
	version,
	advisory: "GHSA-2222-3333-4444",
	reason: "fixes a request smuggling bug in the public relay",
});

async function check(
	base: string,
	head: string,
	exceptions: readonly AgeException[] = [],
	registryStatus = 200,
) {
	const lines: string[] = [];
	const { io, asked } = registry(registryStatus);
	const status = await checkReleaseAge(
		{ base, head, exceptions, nowMs: NOW, log: (line) => lines.push(line) },
		io,
	);
	return { status, output: lines.join("\n"), asked };
}

const BASE = lockfile("@scope/old@1.0.0");

describe("the age of versions a change adds", () => {
	it("refuses a version under seven days old and passes one that is exactly seven", async () => {
		const { status, output } = await check(
			BASE,
			lockfile("@scope/old@1.0.0", "week@1.0.0", "week@1.0.1"),
		);
		assert.equal(status, 1);
		assert.match(
			output,
			/- week@1\.0\.1: published .*, passes from 2026-12-23/,
		);
		assert.doesNotMatch(output, /week@1\.0\.0/);
		assert.equal((await check(BASE, lockfile("week@1.0.0"))).status, 0);
	});

	it("ignores a young version the base already has, without asking the registry", async () => {
		const { status, asked } = await check(
			lockfile("young@2.0.0", "week@1.0.1"),
			lockfile("young@2.0.0"),
		);
		assert.equal(status, 0);
		assert.deepEqual(asked, []);
	});

	it("refuses a version or a package npm has no publish time for", async () => {
		for (const key of ["young@9.9.9", "unpublished@1.0.0"]) {
			const { status, output } = await check(BASE, lockfile(key));
			assert.equal(status, 1);
			assert.match(output, new RegExp(`- ${key}: npm`, "u"));
		}
	});

	it("refuses a package fetched from elsewhere, even under a version the base has", async () => {
		const { status, output } = await check(
			BASE,
			lockfile([
				"@scope/old@1.0.0",
				"{integrity: sha512-AAAA==, tarball: https://example.test/old.tgz}",
			]),
		);
		assert.equal(status, 1);
		assert.match(output, /does not come from the npm registry/);
	});

	it("reports an unreadable registry as unknown, never as a pass", async () => {
		const { status, output } = await check(
			BASE,
			lockfile("week@1.0.0"),
			[],
			503,
		);
		assert.equal(status, 2);
		assert.match(output, /- week@1\.0\.0: the registry answered 503/);
	});

	it("refuses a head lockfile it cannot read rather than finding it unchanged", async () => {
		await assert.rejects(check(BASE, ""), /lists no packages/);
	});
});

describe("exceptions to the wait", () => {
	it("allows the exact version it names and no other", async () => {
		const head = lockfile("young@2.0.0", "week@1.0.1");
		const { status, output } = await check(BASE, head, [
			exception("young", "2.0.0"),
		]);
		assert.equal(status, 1);
		assert.doesNotMatch(output, /- young@/);
		assert.match(output, /- week@1\.0\.1/);
	});

	it("fails on one the lockfile does not hold", async () => {
		const { status, output } = await check(BASE, BASE, [
			exception("young", "2.0.0"),
		]);
		assert.equal(status, 1);
		assert.match(output, /young@2\.0\.0: has an exception but is not in/);
	});

	it("keeps passing the change that added it after its version turns a week old, and reports it to the monitor", async () => {
		const head = lockfile("week@1.0.0", "week@1.0.1");
		const aged = exception("week", "1.0.0");
		assert.equal((await check(lockfile("week@1.0.1"), head, [aged])).status, 0);
		const report = (entry: AgeException, status = 200) =>
			agedExceptions(parseLockfile(head), [entry], NOW, registry(status).io);
		assert.match(
			(await report(aged)).join(),
			/week@1\.0\.0 is no longer needed/,
		);
		assert.match(
			(await report(exception("young", "2.0.0"))).join(),
			/young@2\.0\.0 matches nothing/,
		);
		assert.deepEqual(await report(exception("week", "1.0.1")), []);
		await assert.rejects(report(aged, 503), /answered 503/);
	});

	it("reads the committed list and refuses an entry without a reason, an advisory or an exact version", () => {
		assert.ok(Array.isArray(readAgeExceptions(cue)));
		const schema = readFileSync(
			new URL("../ci/data-models/release_age.cue", import.meta.url),
			"utf8",
		).replace(/^exceptions: \[(?!\.\.\.)[\s\S]*$/mu, "");
		const dir = mkdtempSync(join(tmpdir(), "release-age-"));
		const file = join(dir, "case.cue");
		const read = (entry: AgeException) => {
			writeFileSync(
				file,
				`${schema}\nexceptions: [${JSON.stringify(entry)}]\n`,
			);
			return readAgeExceptions(cue, file);
		};
		const valid = exception("@scope/young", "2.0.0-beta.1");
		try {
			assert.deepEqual(read(valid), [valid]);
			for (const change of [
				{ reason: "urgent" },
				{ advisory: "" },
				{ version: "^2.0.0" },
			])
				assert.throws(() => read({ ...valid, ...change }));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
