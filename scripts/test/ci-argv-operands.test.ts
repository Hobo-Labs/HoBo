import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import fc from "fast-check";
import { cliRootFileReader } from "../ci/affected-lanes.mts";
import {
	commitExists as betterleaksCommitExists,
	isAncestor as betterleaksIsAncestor,
} from "../ci/betterleaks-main-scan.mts";
import { dockerImagePresent } from "../ci/ensure-ci-worker-image.mts";
import { ghCliHttp } from "../ci/merge-flow-metrics.mts";
import {
	commitExists as mainBaseCommitExists,
	isAncestor as mainBaseIsAncestor,
} from "../ci/resolve-main-test-base.mts";

const RECORDER = [
	"#!/bin/sh",
	'for arg in "$0" "$@"; do printf "%s\\0" "$arg"; done >> "$ARGV_LOG"',
	'printf "\\n" >> "$ARGV_LOG"',
	"exit 0",
	"",
].join("\n");

const GH_RECORDER = [
	"#!/bin/sh",
	'case " $* " in *" --input=- "*) cat > /dev/null ;; esac',
	'for arg in "$0" "$@"; do printf "%s\\0" "$arg"; done >> "$ARGV_LOG"',
	'printf "\\n" >> "$ARGV_LOG"',
	"printf '{}'",
	"",
].join("\n");

const dataValue = fc.oneof(
	fc.string({ minLength: 1 }),
	fc.string().map((tail) => `-${tail}`),
	fc.string().map((tail) => `--${tail}`),
);

function parsedOperands(argv: readonly string[]): readonly string[] {
	const end = argv.findIndex(
		(arg) => arg === "--" || arg === "--end-of-options",
	);
	const options = end < 0 ? argv : argv.slice(0, end);
	return [
		...options.filter((arg) => !arg.startsWith("-")),
		...(end < 0 ? [] : argv.slice(end + 1)),
	];
}

describe("CI child processes receive data as operands", () => {
	let bin = "";
	let log = "";
	let previousPath: string | undefined;
	let previousLog: string | undefined;

	before(() => {
		bin = mkdtempSync(join(tmpdir(), "hobo-argv-operands-"));
		log = join(bin, "argv");
		for (const name of ["git", "docker"])
			writeFileSync(join(bin, name), RECORDER, { mode: 0o755 });
		writeFileSync(join(bin, "gh"), GH_RECORDER, { mode: 0o755 });
		previousPath = process.env.PATH;
		previousLog = process.env.ARGV_LOG;
		process.env.PATH = [bin, previousPath ?? ""].join(delimiter);
		process.env.ARGV_LOG = log;
	});

	after(() => {
		process.env.PATH = previousPath;
		if (previousLog === undefined) delete process.env.ARGV_LOG;
		else process.env.ARGV_LOG = previousLog;
		rmSync(bin, { recursive: true, force: true });
	});

	function invocations(run: () => void): readonly (readonly string[])[] {
		writeFileSync(log, "");
		run();
		return readFileSync(log, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((record) => record.split("\0").slice(1, -1));
	}

	function assertOperand(
		run: () => void,
		operand: string,
		command: string,
	): void {
		const calls = invocations(run).filter((argv) => argv.includes(command));
		assert.ok(calls.length > 0, `no ${command} call`);
		for (const argv of calls)
			assert.ok(
				parsedOperands(argv).includes(operand),
				`${JSON.stringify(operand)} is not one operand of ${JSON.stringify(argv)}`,
			);
	}

	it("passes revisions to git after the end of its options", () => {
		fc.assert(
			fc.property(dataValue, dataValue, (ancestor, commit) => {
				for (const isAncestor of [betterleaksIsAncestor, mainBaseIsAncestor]) {
					const calls = invocations(() => isAncestor(ancestor, commit));
					assert.equal(calls.length, 1);
					const operands = parsedOperands(calls[0] ?? []);
					assert.deepEqual(operands.slice(-2), [ancestor, commit]);
				}
				for (const commitExists of [
					betterleaksCommitExists,
					mainBaseCommitExists,
				])
					assertOperand(
						() => commitExists(ancestor),
						`${ancestor}^{commit}`,
						"cat-file",
					);
			}),
			{ numRuns: 25 },
		);
	});

	it("reads a base file through one git operand whatever the ref", () => {
		fc.assert(
			fc.property(dataValue, (base) => {
				assertOperand(
					() => cliRootFileReader(base)("package.json", "base"),
					`${base}:package.json`,
					"show",
				);
				assertOperand(() => cliRootFileReader(base), base, "merge-base");
			}),
			{ numRuns: 25 },
		);
	});

	it("passes an image reference to docker after the end of its flags", () => {
		fc.assert(
			fc.property(dataValue, (ref) => {
				assertOperand(() => dockerImagePresent(ref), ref, "inspect");
			}),
			{ numRuns: 25 },
		);
	});
	it("passes a GitHub API path to gh after the end of its flags", async () => {
		await fc.assert(
			fc.asyncProperty(
				dataValue.filter((route) => !route.includes("\0")),
				fc.option(fc.constantFrom("POST", "PATCH")),
				async (route, method) => {
					writeFileSync(log, "");
					await ghCliHttp().github(
						`/${route}`,
						method === null
							? undefined
							: { method, writes: "issue", body: "{}" },
					);
					const calls = readFileSync(log, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((record) => record.split("\0").slice(1, -1));
					assert.equal(calls.length, 1);
					const argv = calls[0] ?? [];
					assert.deepEqual(parsedOperands(argv), ["api", route]);
					assert.ok(argv.includes(`--method=${method ?? "GET"}`));
				},
			),
			{ numRuns: 25 },
		);
	});
});
