import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessScorecard } from "../scripts/checks/fleet-enrollment-readiness.mts";
import { testRunner } from "../scripts/test/support/test-runner.ts";

const { describe, it } = await testRunner();

const scorecardPath = join(
	import.meta.dirname,
	"..",
	"docs/ci/fleet-enrollment-scorecard.md",
);

type ParsedRow = {
	section: string;
	requirement: string;
	status: string;
	evidence: string;
	line: string;
};

function parseScorecardRows(markdown: string): ParsedRow[] {
	const rows: ParsedRow[] = [];
	for (const line of markdown.split("\n")) {
		if (!line.startsWith("|") || /^\|\s*---/.test(line)) continue;
		const cells = line
			.split("|")
			.map((cell) => cell.trim())
			.filter(Boolean);
		if (cells.length < 4 || cells[0] === "Section") continue;
		rows.push({
			section: cells[0] ?? "",
			requirement: cells[1] ?? "",
			status: (cells[2] ?? "").toLowerCase(),
			evidence: cells[3] ?? "",
			line,
		});
	}
	return rows;
}

describe("fleet enrollment scorecard", () => {
	it("blocks the readiness check for unresolved or malformed scorecards", () => {
		const script = join(
			import.meta.dirname,
			"..",
			"scripts/checks/fleet-enrollment-readiness.mts",
		);
		const run = (path: string) =>
			spawnSync(
				process.execPath,
				["--experimental-strip-types", script, path],
				{ encoding: "utf8" },
			);
		const current = run(scorecardPath);
		const assessment = assessScorecard(readFileSync(scorecardPath, "utf8"));
		assert.equal(current.status, assessment.ready ? 0 : 1);
		assert.ok(
			(assessment.ready ? current.stdout : current.stderr).includes(
				assessment.message,
			),
		);
		const dir = mkdtempSync(join(tmpdir(), "fleet-scorecard-"));
		try {
			const path = join(dir, "scorecard.md");
			writeFileSync(
				path,
				"| Section | Requirement | Status | Evidence |\n| --- | --- | --- | --- |\n| 1 | example | pass |\n",
			);
			assert.equal(run(path).status, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const evidence = `case "example" in example.test.ts, verified at ${"a".repeat(40)}`;
		const expected = [
			{ section: "1", item: "example", status: "pass" as const, evidence },
		];
		const complete = `| Section | Requirement | Status | Evidence |\n| --- | --- | --- | --- |\n| 1 | example | pass | ${evidence} |\n`;
		assert.equal(assessScorecard(complete, expected).ready, true);
		assert.equal(
			assessScorecard(complete.replace(evidence, "a design document"), expected)
				.ready,
			false,
		);
		assert.equal(assessScorecard("", expected).ready, false);
		assert.equal(assessScorecard(complete, []).ready, false);
	});

	it("reports scoped evidence and keeps unverified release requirements visible", () => {
		const markdown = readFileSync(scorecardPath, "utf8");
		const rows = parseScorecardRows(markdown);
		const bad = new Set([
			"partial",
			"fail",
			"failed",
			"deferred",
			"todo",
			"skip",
		]);
		const allowed = new Set([
			"pass",
			"not-verified",
			"blocked-on-credentials",
			"not-implemented",
		]);

		const invalidStatus: string[] = [];
		const unknownStatus: string[] = [];
		for (const row of rows) {
			if (bad.has(row.status)) invalidStatus.push(row.line);
			else if (!allowed.has(row.status)) unknownStatus.push(row.line);
		}
		assert.deepEqual(invalidStatus, []);
		assert.deepEqual(unknownStatus, []);

		const passRows = rows.filter((row) => row.status === "pass");
		const blockedRows = rows.filter(
			(row) => row.status === "blocked-on-credentials",
		);
		const notImplementedRows = rows.filter(
			(row) => row.status === "not-implemented",
		);
		const notVerifiedRows = rows.filter((row) => row.status === "not-verified");

		for (const row of passRows) {
			assert.match(row.evidence, /verified at [a-f0-9]{40}/);
			const testCase = row.evidence.match(/case "([^"]+)"/)?.[1];
			const testPath = row.evidence.match(
				/(?:packages|test|scripts\/test)\/[^ ,]+\.test\.ts/,
			)?.[0];
			if (testCase && testPath)
				assert.ok(
					readFileSync(
						join(import.meta.dirname, "..", testPath),
						"utf8",
					).includes(testCase),
				);
			else assert.match(row.evidence, /artifact:\s*https:\/\/\S+/);
		}
		const crashRows = rows.filter((row) =>
			row.requirement.startsWith("Crash cut "),
		);
		const guardrailRows = rows.filter((row) =>
			row.requirement.startsWith("Guardrail "),
		);
		const gateRows = rows.filter((row) =>
			/\bG\d+ production gate$/.test(row.requirement),
		);
		const liveRows = rows.filter((row) =>
			row.requirement.startsWith("G9 live:"),
		);
		assert.equal(crashRows.length, 15);
		assert.equal(guardrailRows.length, 20);
		assert.equal(gateRows.length, 11);
		assert.equal(liveRows.length, 10);
		for (const row of [...gateRows, ...liveRows].filter(
			(row) => row.status === "pass",
		))
			assert.match(row.evidence, /artifact:\s*https:\/\/\S+/);

		const g9Blocked = blockedRows.filter(
			(row) =>
				row.requirement.startsWith("G9 ") ||
				row.requirement.startsWith("G9 live:") ||
				row.section === "18.9" ||
				row.requirement === "G9 production gate" ||
				row.requirement === "G10 production gate" ||
				row.requirement === "Final handoff vertical slice",
		);
		assert.equal(g9Blocked.length, blockedRows.length);

		for (const row of blockedRows) {
			assert.match(row.evidence, /GitHub App/i);
			assert.match(row.evidence, /Installation ID/i);
			assert.match(row.evidence, /Postgres/i);
			assert.match(row.evidence, /Kubernetes|Station/i);
			assert.match(row.evidence, /Dagger/i);
		}

		const totalMatch = markdown.match(/Total rows:\s*(\d+)/);
		assert.notEqual(totalMatch, null);
		assert.equal(Number(totalMatch?.[1]), rows.length);

		const passMatch = markdown.match(/Pass:\s*(\d+)/);
		const blockedMatch = markdown.match(
			/Blocked on credentials \(G9 live staging\):\s*(\d+)/,
		);
		const notImplementedMatch = markdown.match(/Not implemented:\s*(\d+)/);
		const notVerifiedMatch = markdown.match(/Not verified:\s*(\d+)/);
		assert.notEqual(passMatch, null);
		assert.notEqual(blockedMatch, null);
		assert.notEqual(notImplementedMatch, null);
		assert.notEqual(notVerifiedMatch, null);
		assert.equal(Number(passMatch?.[1]), passRows.length);
		assert.equal(Number(blockedMatch?.[1]), blockedRows.length);
		assert.equal(Number(notImplementedMatch?.[1]), notImplementedRows.length);
		assert.equal(Number(notVerifiedMatch?.[1]), notVerifiedRows.length);
		assert.equal(
			passRows.length +
				blockedRows.length +
				notImplementedRows.length +
				notVerifiedRows.length,
			rows.length,
		);
	});
});
