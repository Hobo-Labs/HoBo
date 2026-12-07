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
	join(root, ".github/workflows/hobo-ci.yml"),
	"utf8",
);

function traceArtifactName(
	jobId: string,
	disambiguator: string,
	attempt: string,
) {
	const match = ACTION.match(
		/Upload trace artifact[\s\S]*?\n\s+name:\s*(.+)$/m,
	);
	const template = match?.[1]?.trim();
	expect(template, "ci-trace action declares artifact name").toBeTruthy();
	if (!template) throw new Error("ci-trace action declares no artifact name");
	return template
		.replace(/\$\{\{\s*github\.job\s*\}\}/gu, jobId)
		.replace(/\$\{\{\s*inputs\.disambiguator\s*\}\}/gu, disambiguator)
		.replace(/\$\{\{\s*github\.run_attempt\s*\}\}/gu, attempt);
}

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

	it("gives each unsharded test job that traces a distinct artifact name", () => {
		const block = (id: string) => {
			const start = WORKFLOW.indexOf(`\n  ${id}:\n`);
			expect(start, id).toBeGreaterThan(-1);
			const next = WORKFLOW.slice(start + 1).search(/\n {2}[\w-]+:\n/u);
			return WORKFLOW.slice(start, next === -1 ? undefined : start + 1 + next);
		};
		const ids = ["workspace_tests", "scripts-tests", "main_workspace_tests"];
		const names = new Set(
			ids.map((id) => {
				const job = block(id);
				expect(job, id).not.toMatch(/^ {4}strategy:/mu);
				expect(job, id).toMatch(
					/uses: \$\/\.github\/actions\/ci-trace\n\s+with:\n\s+disambiguator: 0\n/u,
				);
				return traceArtifactName(id, "0", "1");
			}),
		);
		expect(names.size).toBe(ids.length);
	});
});
