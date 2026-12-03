import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const script = join(
	import.meta.dirname,
	"../../.github/actions/route-runner/boat-refusing.sh",
);

type Job = {
	labels: string[];
	runner_name: string;
	started_at: string;
	completed_at: string | null;
	conclusion: string | null;
	id?: number;
	steps?: { name: string; conclusion: string | null }[];
};

function probe(jobs: Job[], log = "") {
	const dir = mkdtempSync(join(tmpdir(), "boat-refusing-"));
	try {
		writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs }));
		writeFileSync(join(dir, "job.log"), log);
		writeFileSync(
			join(dir, "gh"),
			`#!/usr/bin/env bash\necho "$2" >> "${dir}/calls"\ncase "$2" in *'/jobs?'*) cat "${dir}/jobs.json";; *'/logs') cat "${dir}/job.log";; *) echo 1;; esac\n`,
		);
		chmodSync(join(dir, "gh"), 0o755);
		const output = join(dir, "output");
		writeFileSync(output, "");
		const result = spawnSync("bash", [script], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH}`,
				GITHUB_REPOSITORY: "o/r",
				GITHUB_OUTPUT: output,
			},
		});
		assert.equal(result.status, 0, result.stderr);
		return {
			refusing: readFileSync(output, "utf8").trim(),
			stdout: result.stdout,
			calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n"),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const ago = (seconds: number) =>
	new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");
const refused = (at: number): Job => ({
	labels: ["boat"],
	runner_name: "ref-1",
	started_at: ago(at),
	completed_at: ago(at - 20),
	conclusion: "failure",
});
const sustained = (at: number): Job => ({
	labels: ["boat"],
	runner_name: "ref-2",
	started_at: ago(at),
	completed_at: ago(at - 600),
	conclusion: "success",
});

const clock = (secondsFromNow: number) =>
	new Date(Date.now() + secondsFromNow * 1000).toISOString().slice(11, 16);
const refusedAtSetup = (at: number): Job => ({
	...refused(at),
	id: 7,
	steps: [
		{ name: "Set up job", conclusion: "success" },
		{ name: "Set up runner", conclusion: "failure" },
	],
});
const quotaLog = (reset: string) =>
	`##[error]You used all 200 sandbox starts included in the last 24 hours.\nNew ones can start again at ${reset} UTC.\n`;

describe("the merge-group Boat refusal probe", () => {
	it("keeps merge-group jobs off Boat until the start quota named by a runner-setup refusal resets", () => {
		const { refusing, stdout, calls } = probe(
			[refusedAtSetup(300), sustained(2000)],
			quotaLog(clock(7200)),
		);
		assert.equal(refusing, "refusing=true");
		assert.match(stdout, /accepts new starts again at/);
		assert.ok(calls.includes("repos/o/r/actions/jobs/7/logs"));
	});

	it("routes to Boat again once the named quota reset has passed", () => {
		assert.equal(
			probe([refusedAtSetup(3 * 3600)], quotaLog(clock(-3600))).refusing,
			"refusing=false",
		);
	});

	it("keeps merge-group jobs off Boat after one recent runner-setup refusal without a reset time", () => {
		assert.equal(
			probe([refusedAtSetup(300), sustained(2000)]).refusing,
			"refusing=true",
		);
	});

	it("keeps merge-group jobs off Boat after two jobs failed at start since the last sustained one", () => {
		const { refusing, stdout } = probe([
			refused(300),
			refused(900),
			sustained(2000),
		]);
		assert.equal(refusing, "refusing=true");
		assert.match(stdout, /2 boat job\(s\) failed within 60s/);
	});

	it("reads only HoBo CI merge-group runs, where the explicit Boat route runs", () => {
		const [runs] = probe([]).calls;
		assert.match(
			runs ?? "",
			/^repos\/o\/r\/actions\/workflows\/hobo-ci\.yml\/runs\?event=merge_group&created=%3E%3D/u,
		);
	});

	it("routes to Boat when a job sustained after the refusals", () => {
		assert.equal(
			probe([sustained(200), refused(900), refused(1200)]).refusing,
			"refusing=false",
		);
	});

	it("routes to Boat after a single refusal", () => {
		assert.equal(
			probe([refused(300), sustained(2000)]).refusing,
			"refusing=false",
		);
	});

	it("ignores jobs on other labels", () => {
		const other = { ...refused(300), labels: ["ubuntu-24.04"] };
		assert.equal(
			probe([other, { ...other, started_at: ago(400) }]).refusing,
			"refusing=false",
		);
	});
});
