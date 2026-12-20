import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const ACTION = readFileSync(
	join(root, ".github/actions/ci-trace/action.yml"),
	"utf8",
);
const WORKFLOW = readFileSync(
	join(root, "scripts/test/fixtures/legacy-hobo-fabric.yml"),
	"utf8",
);

describe("ci-trace action artifact names", () => {
	it("skips export when the trace script is absent", () => {
		expect(ACTION).toMatch(/CI trace skipped/u);
		expect(ACTION).toMatch(/scripts\/ci\/ci-trace\.mts/u);
	});

	it("skips artifact upload when export reports no turbo runs", () => {
		expect(ACTION).toMatch(/id: export/m);
		expect(ACTION).toMatch(/upload=false.*GITHUB_OUTPUT/s);
		const upload = ACTION.slice(
			ACTION.indexOf("- name: Upload trace artifact"),
		);
		expect(upload).toMatch(/if: steps\.export\.outputs\.upload == 'true'/);
	});

	it("never fails the job it reports on when the upload fails", () => {
		const upload = ACTION.slice(
			ACTION.indexOf("- name: Upload trace artifact"),
		);
		expect(upload).toMatch(/^\s+continue-on-error: true$/mu);
		const exportStep = ACTION.slice(
			ACTION.indexOf("- name: Export OTel trace"),
			ACTION.indexOf("- name: Upload trace artifact"),
		);
		expect(exportStep).not.toMatch(/continue-on-error/u);
	});

	it("includes the disambiguator between job id and run attempt", () => {
		expect(ACTION).toMatch(
			/name: ci-trace-\$\{\{ github\.job \}\}-\$\{\{ inputs\.disambiguator \}\}-\$\{\{ github\.run_attempt \}\}/,
		);
	});

	it("gives the main workspace tests one unsharded trace artifact", () => {
		const jobBlock = (text: string, id: string) =>
			text.split(`\n  ${id}:\n`)[1]?.split(/\n {2}[A-Za-z0-9_-]+:\n/u)[0] ?? "";
		expect(jobBlock(WORKFLOW, "main_workspace_tests")).not.toMatch(
			/^ {4}strategy:/mu,
		);
		expect(jobBlock(WORKFLOW, "main_workspace_tests")).toMatch(
			/uses: \$\/\.github\/actions\/ci-trace\n\s+with:\n\s+disambiguator: 0\n/u,
		);
	});
});
