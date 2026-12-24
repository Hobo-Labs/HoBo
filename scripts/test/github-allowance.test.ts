import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allowanceFindings } from "../checks/lint-actions.ts";
import {
	AllowanceKept,
	assertMayRead,
	BUDGET,
	budgetFindings,
	keptForOthers,
	READERS,
	type Reader,
} from "../ci/github-allowance.mts";

const NOW = Date.parse("2026-12-24T01:00:00Z");
const HOUR_MS = 3_600_000;

const withReaders = (changes: Readonly<Record<string, Partial<Reader>>>) => ({
	...BUDGET,
	readers: Object.fromEntries(
		Object.entries<Reader>(READERS).map(([name, reader]) => [
			name,
			{ ...reader, ...changes[name] },
		]),
	),
});

describe("the shared GitHub API allowance", () => {
	it("holds every reader's worst hour that never gives way, and a whole pass of any that does", () => {
		assert.deepEqual(budgetFindings(BUDGET), []);
	});

	it("refuses the readers as they were on 2026-12-24, when the allowance ran out", () => {
		const before = withReaders({
			"fabric-pull-request": { requestsPerRun: 45 },
			"provider-ledger": { requestsPerRun: 450 },
			"ci-health": { requestsPerRun: 700, givesWay: false },
			"merge-flow": { requestsPerRun: 600, givesWay: false },
		});
		assert.match(budgetFindings(before).join("\n"), /over GitHub's limit/u);
	});

	it("refuses the merge-flow and CI health spending of that hour on its own", () => {
		const before = withReaders({
			"ci-health": { requestsPerRun: 700, givesWay: false },
			"merge-flow": { requestsPerRun: 600, givesWay: false },
		});
		assert.match(budgetFindings(before).join("\n"), /over GitHub's limit/u);
	});

	it("refuses recovery or a required check that gives way", () => {
		assert.deepEqual(
			budgetFindings(withReaders({ "queue-recovery": { givesWay: true } })),
			["queue-recovery: a recovery reader must not give way"],
		);
	});

	it("keeps less for others as the hour runs out, and nothing once it has reset", () => {
		const kept = keptForOthers(BUDGET);
		const read = (remaining: number, resetAtMs: number) => () =>
			assertMayRead({ limit: BUDGET.hourlyLimit, remaining, resetAtMs }, NOW);
		assert.doesNotThrow(read(kept, NOW + HOUR_MS));
		assert.throws(read(kept - 1, NOW + HOUR_MS), AllowanceKept);
		assert.doesNotThrow(read(kept - 1, NOW + HOUR_MS / 2));
		assert.throws(read(0, NOW + 60_000), AllowanceKept);
		assert.doesNotThrow(read(0, NOW - 1));
	});
});

describe("workflows that start by themselves", () => {
	const workflow = (on: string, step: string) =>
		new Map([
			["new.yml", `on:\n${on}\njobs:\n  a:\n    steps:\n      - ${step}\n`],
		]);
	const token = `run: "echo \${{ github.token }}"`;
	const actions = new Map([
		["outer", "uses: ./.github/actions/inner"],
		["inner", "token: ${{ github.token }}"],
		["plain", "run: ls"],
	]);

	it("need an entry once they or an action they use name the token", () => {
		for (const step of [
			token,
			"uses: ./.github/actions/outer",
			"uses: $/.github/actions/inner",
		])
			assert.match(
				allowanceFindings(workflow("  push:", step), actions).join("\n"),
				/^new\.yml: starts by itself/u,
				step,
			);
	});

	it("need none when a person starts them or nothing names the token", () => {
		assert.deepEqual(
			allowanceFindings(workflow("  workflow_dispatch:", token), actions),
			[],
		);
		assert.deepEqual(
			allowanceFindings(
				workflow("  push:", "uses: ./.github/actions/plain"),
				actions,
			),
			[],
		);
	});

	it("may not be scheduled more often than their entry says", () => {
		const found = (cron: string) =>
			allowanceFindings(
				new Map([
					[
						"merge-queue-reaper.yml",
						workflow(`  schedule:\n    - cron: "${cron}"`, token).get(
							"new.yml",
						) ?? "",
					],
				]),
				actions,
			);
		assert.deepEqual(found("*/5 * * * *"), []);
		assert.match(
			found("*/2 * * * *").join("\n"),
			/its schedule starts 30 runs an hour/u,
		);
		assert.match(found("* * * * *").join("\n"), /starts 60 runs an hour/u);
	});
});
