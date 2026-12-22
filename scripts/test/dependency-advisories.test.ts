import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	type AdvisoryIo,
	checkAdded,
	type Exception,
	readExceptions,
} from "../ci/dependency-advisories.mts";
import { parseLockfile, productionPackages } from "../lib/pnpm-lockfile.mts";

const cue = process.env.HOBO_CUE_BIN || "cue";

type Pins = Readonly<Record<string, string>>;

function lockfile(production: Pins, development: Pins = {}): string {
	const group = (name: string, pins: Pins) =>
		Object.keys(pins).length === 0
			? []
			: [
					`    ${name}:`,
					...Object.entries(pins).flatMap(([dep, version]) => [
						`      ${dep}:`,
						`        specifier: ${version}`,
						`        version: ${version}`,
					]),
				];
	return [
		"lockfileVersion: '9.0'",
		"",
		"importers:",
		"",
		"  .:",
		...group("dependencies", production),
		...group("devDependencies", development),
		"",
		"snapshots:",
		...Object.entries({ ...development, ...production }).flatMap(
			([dep, version]) => ["", `  ${dep}@${version}: {}`],
		),
		"",
	].join("\n");
}

const ADVISORY = "GHSA-2222-3333-4444";
const VULNERABLE = new Set(["tar@6.2.1", "tar@7.5.22"]);

function registry(statuses: number[] = []) {
	const asked: Record<string, string[]>[] = [];
	const io: AdvisoryIo = {
		wait: () => Promise.resolve(),
		fetch: (_url, init) => {
			const status = statuses.shift() ?? 200;
			if (status !== 200) return Promise.resolve(new Response("", { status }));
			const packages: Record<string, string[]> = JSON.parse(String(init?.body));
			asked.push(packages);
			return Promise.resolve(
				Response.json(
					Object.fromEntries(
						Object.entries(packages)
							.filter(([name, versions]) =>
								versions.some((version) =>
									VULNERABLE.has(`${name}@${version}`),
								),
							)
							.map(([name]) => [
								name,
								[
									{
										url: `https://github.com/advisories/${ADVISORY}`,
										severity: "critical",
										title: "path traversal",
										vulnerable_versions: "<8.0.2",
									},
								],
							]),
					),
				),
			);
		},
	};
	return { io, asked };
}

async function check(
	base: string,
	head: string,
	exceptions: readonly Exception[] = [],
	statuses: number[] = [],
) {
	const lines: string[] = [];
	const { io, asked } = registry(statuses);
	const status = await checkAdded(
		{
			base,
			head,
			exceptions,
			today: "2026-12-22",
			log: (line) => lines.push(line),
		},
		io,
	);
	return { status, output: lines.join("\n"), asked };
}

describe("production packages of a lockfile", () => {
	it("follows production and optional edges, aliases and peers, not development ones", () => {
		const packages = productionPackages(
			parseLockfile(
				[
					"importers:",
					"  .:",
					"    dependencies:",
					"      '@scope/app':",
					"        specifier: 1.0.0",
					"        version: 1.0.0(peer@2.0.0)",
					"      renamed:",
					"        specifier: npm:real@3.0.0",
					"        version: real@3.0.0",
					"    devDependencies:",
					"      dev-only:",
					"        specifier: 1.0.0",
					"        version: 1.0.0",
					"snapshots:",
					"  '@scope/app@1.0.0(peer@2.0.0)':",
					"    dependencies:",
					"      peer: 2.0.0",
					"    optionalDependencies:",
					"      optional: 4.0.0",
					"  peer@2.0.0: {}",
					"  optional@4.0.0: {}",
					"  real@3.0.0: {}",
					"  dev-only@1.0.0: {}",
				].join("\n"),
			),
		);
		assert.deepEqual(
			packages,
			new Map([
				["@scope/app", new Set(["1.0.0"])],
				["optional", new Set(["4.0.0"])],
				["peer", new Set(["2.0.0"])],
				["real", new Set(["3.0.0"])],
			]),
		);
	});

	it("refuses a lockfile it cannot read rather than finding it clean", () => {
		assert.throws(() => productionPackages(parseLockfile("")), /no importers/);
	});
});

describe("advisories a change adds", () => {
	it("fails on an added vulnerable version and names it", async () => {
		const { status, output } = await check(
			lockfile({ ws: "8.23.2" }),
			lockfile({ ws: "8.23.2", tar: "7.5.22" }),
		);
		assert.equal(status, 1);
		assert.match(output, /tar@7\.5\.22: critical GHSA-2222-3333-4444/);
	});

	it("passes a change that leaves an already vulnerable package alone, without asking the registry", async () => {
		const { status, asked } = await check(
			lockfile({ tar: "7.5.22" }),
			lockfile({ tar: "7.5.22" }, { vitest: "5.1.2" }),
		);
		assert.equal(status, 0);
		assert.deepEqual(asked, []);
	});

	it("passes an upgrade that keeps an advisory its base already had", async () => {
		const { status } = await check(
			lockfile({ tar: "6.2.1" }),
			lockfile({ tar: "7.5.22" }),
		);
		assert.equal(status, 0);
	});

	it("passes a vulnerable development dependency", async () => {
		const { status } = await check(
			lockfile({ ws: "8.23.2" }),
			lockfile({ ws: "8.23.2" }, { tar: "7.5.22" }),
		);
		assert.equal(status, 0);
	});

	it("honours an exception through its expiry date and no longer", async () => {
		const head = lockfile({ tar: "7.5.22" });
		const exception = {
			advisory: ADVISORY,
			package: "tar",
			reason: "only packs archives this repository wrote",
		};
		const run = (expires: string) =>
			check(lockfile({ ws: "1.0.0" }), head, [{ ...exception, expires }]);
		assert.equal((await run("2026-12-22")).status, 0);
		assert.equal((await run("2026-12-21")).status, 1);
	});

	it("retries the registry, then fails instead of passing unread", async () => {
		const base = lockfile({ ws: "1.0.0" });
		const head = lockfile({ ws: "1.0.0", tar: "8.0.2" });
		assert.equal((await check(base, head, [], [503, 429])).status, 0);
		await assert.rejects(
			check(base, head, [], [503, 503, 503, 503]),
			/could not read npm advisories: the registry answered 503/,
		);
	});
});

describe("advisory exceptions", () => {
	it("reads the committed exceptions", () => {
		assert.ok(Array.isArray(readExceptions(cue)));
	});

	it("refuses an exception without a reason or a real expiry date", () => {
		const dir = mkdtempSync(join(tmpdir(), "advisories-"));
		const schema = new URL(
			"../ci/data-models/dependency_advisories.cue",
			import.meta.url,
		).pathname;
		const valid = {
			advisory: ADVISORY,
			package: "tar",
			reason: "only packs archives this repository wrote",
			expires: "2027-01-31",
		};
		const exported = (entry: Exception) => {
			const file = join(dir, "case.cue");
			writeFileSync(
				file,
				readFileSync(schema, "utf8").replace(
					/^exceptions: \[\n[\s\S]*?^\]$|^exceptions: \[\]$/mu,
					`exceptions: [${JSON.stringify(entry)}]`,
				),
			);
			return readExceptions(cue, file);
		};
		try {
			assert.deepEqual(exported(valid), [valid]);
			for (const change of [
				{ reason: "" },
				{ expires: "2027-02-31" },
				{ expires: "never" },
				{ advisory: "CVE-2026-1" },
			])
				assert.throws(() => exported({ ...valid, ...change }));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
