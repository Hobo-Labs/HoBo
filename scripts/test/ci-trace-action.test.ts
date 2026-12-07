import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadLanes, plan } from "../ci/ci-lanes.mts";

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
	return template!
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

	it("gives each lane bucket, workspace shards included, a distinct artifact name", () => {
		const jobBlock = (id: string) =>
			WORKFLOW.split(`\n  ${id}:\n`)[1]?.split(/\n {2}[A-Za-z0-9_-]+:\n/u)[0] ??
			"";
		const lanesBlock = jobBlock("lanes");
		expect(lanesBlock).toMatch(/matrix:\s*\n\s+bucket:/);
		expect(lanesBlock).toMatch(
			/uses: \$\/\.github\/actions\/ci-trace[\s\S]*disambiguator: \$\{\{ matrix\.bucket\.name \}\}/,
		);
		expect(jobBlock("lanes-privileged")).toMatch(
			/uses: \$\/\.github\/actions\/ci-trace[\s\S]*disambiguator: privileged/,
		);
		for (const event of ["pull_request", "merge_group"]) {
			const result = plan({
				lanes: loadLanes(join(root, "scripts/ci/lanes")),
				event,
				changed: null,
				attestedJobs: [],
				scope: () => ({ needed: true, reason: "planned" }),
				targetSeconds: 240,
				maxBuckets: 6,
				cpus: 4,
				runners: { runner: "hobo", docker: "ubuntu-26.04" },
			});
			expect(
				result.planned.filter((id) => id.startsWith("workspace-tests")),
			).toHaveLength(8);
			const buckets = [
				...result.buckets.map(({ name }) => ["lanes", name] as const),
				...result.privileged.map(
					() => ["lanes-privileged", "privileged"] as const,
				),
			];
			const names = new Set(
				buckets.map(([job, disambiguator]) =>
					traceArtifactName(job, disambiguator, "1"),
				),
			);
			expect(names.size).toBe(buckets.length);
		}
	});
});
