import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Finding } from "../ci/dependency-advisories.mts";
import {
	advisoryVerdict,
	ageExceptionVerdict,
	configuredEcosystems,
	type UpdaterRun,
	updaterVerdict,
} from "../ci/dependency-monitor.mts";

const NOW = Date.parse("2026-12-22T12:00:00Z");

const finding: Finding = {
	advisory: "GHSA-2222-3333-4444",
	package: "tar",
	version: "7.5.22",
	severity: "critical",
	title: "path traversal",
	affected: "<8.0.2",
};
const exception = {
	advisory: finding.advisory,
	package: "tar",
	reason: "only packs archives this repository wrote",
	expires: "2027-01-31",
};

function run(
	job: string,
	createdAt: string,
	conclusion = "success",
): UpdaterRun {
	return {
		name: `${job} in /. - Update #1`,
		conclusion,
		createdAt,
		url: `https://github.com/o/r/actions/runs/${createdAt}`,
	};
}

describe("known vulnerabilities in the production tree", () => {
	it("breaches on an open advisory and clears once it is excepted", () => {
		const open = advisoryVerdict([finding], [], "2026-12-22");
		assert.equal(open.state, "breach");
		assert.equal(open.summary, "1 known vulnerability in 1 production package");
		assert.equal(
			advisoryVerdict([finding], [exception], "2026-12-22").state,
			"clear",
		);
	});

	it("breaches on an expired exception and on one that matches nothing", () => {
		const expired = advisoryVerdict([finding], [exception], "2027-02-01");
		assert.equal(expired.state, "breach");
		assert.match(expired.evidence.join("\n"), /expired on 2027-01-31/);
		const unused = advisoryVerdict([], [exception], "2026-12-22");
		assert.equal(unused.state, "breach");
		assert.match(unused.evidence.join("\n"), /matches nothing/);
	});
});

describe("exceptions to the seven-day wait", () => {
	it("breaches on an exception that is no longer needed and names it", () => {
		assert.equal(ageExceptionVerdict([], []).state, "clear");
		const verdict = ageExceptionVerdict([], ["the exception for tar@8.0.2"]);
		assert.equal(verdict.state, "breach");
		assert.deepEqual(verdict.evidence, [
			"the exception for tar@8.0.2; delete it",
		]);
	});
});

describe("a stopped updater", () => {
	const verdict = (runs: readonly UpdaterRun[]) =>
		updaterVerdict(["npm", "github-actions"], runs, NOW);
	const actions = run("github_actions", "2026-12-21T14:35:50Z");

	it("clears when the latest run of every ecosystem passed", () => {
		assert.equal(
			verdict([
				actions,
				run("npm_and_yarn", "2026-12-14T14:35:57Z", "failure"),
				run("npm_and_yarn", "2026-12-21T14:35:50Z"),
			]).state,
			"clear",
		);
	});

	it("names the ecosystem whose latest run failed, was cancelled, is old or is missing", () => {
		for (const runs of [
			[run("npm_and_yarn", "2026-12-21T14:35:50Z", "failure")],
			[run("npm_and_yarn", "2026-12-21T14:35:50Z", "cancelled")],
			[run("npm_and_yarn", "2026-12-12T14:35:50Z")],
			[],
		]) {
			const { state, summary } = verdict([actions, ...runs]);
			assert.equal(state, "breach");
			assert.equal(summary, "Dependabot is not updating npm");
		}
	});

	it("reads the ecosystems from the configuration and refuses an empty one", () => {
		assert.deepEqual(
			configuredEcosystems(
				'updates:\n  - package-ecosystem: npm\n  - package-ecosystem: "github-actions"\n',
			),
			["npm", "github-actions"],
		);
		assert.throws(() => configuredEcosystems("version: 2"), /no ecosystem/);
	});
});
