import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	jobMinutes,
	ledgerLabels,
	ledgerMessage,
	ledgerState,
	scanProviderLedger,
} from "../ci/provider-ledger.mts";
import {
	type ExternalCandidate,
	externalCandidates,
	type JsonValue,
	LEDGER_RESERVE_MINUTES_PER_SLOT,
	ledgerObservation,
	onDemandSlots,
	PROVIDER_LEDGER_KIND,
	parseProviderLedger,
	prepaidVerdict,
	providerLedgerObserver,
	selfHostedLadder,
	utcMonth,
} from "../ci/route-runner.mts";

const config = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);
const NOW = Date.parse("2026-12-15T12:00:00Z");
const BLACKSMITH = "blacksmith-2vcpu-ubuntu-2404";
const DEPOT = "depot-ubuntu-24.04";

const candidates = externalCandidates(
	config,
	JSON.parse(config).runnerRouting.externalPools,
);
const byProvider = (provider: string): ExternalCandidate => {
	const found = candidates.find((entry) => entry.provider === provider);
	assert.ok(found, provider);
	return found;
};

const ledgerText = (
	labels: Record<string, { minutes: number; lastPickupAtMs?: number }>,
	observedAtMs = NOW,
	month = utcMonth(NOW),
) =>
	JSON.stringify({
		v: 1,
		kind: PROVIDER_LEDGER_KIND,
		month,
		observedAtMs,
		labels,
	});

const job = (
	label: string,
	startedAt: string,
	completedAt?: string,
): JsonValue => ({
	labels: [label],
	runner_name: "runner-1",
	started_at: startedAt,
	completed_at: completedAt ?? null,
	status: completedAt ? "completed" : "in_progress",
});

describe("every enabled provider is routable or refused for a stated reason", () => {
	const integrations: {
		provider: string;
		enabled?: boolean;
		runsOn: string[];
	}[] = JSON.parse(config).integrations;

	it("keeps every integration enabled and offered as a candidate", () => {
		for (const integration of integrations) {
			assert.notEqual(integration.enabled, false, integration.provider);
			for (const label of integration.runsOn)
				assert.ok(
					candidates.some((entry) => entry.label === label),
					`${integration.provider} ${label} is never a routing candidate`,
				);
		}
	});

	it("gives every metered integration a ledger allowance unless it has no prepaid minutes", async () => {
		const ledger = providerLedgerObserver({
			now: () => NOW,
			readLedger: async () =>
				ledgerText({
					[BLACKSMITH]: { minutes: 0, lastPickupAtMs: NOW - 60_000 },
					[DEPOT]: { minutes: 0, lastPickupAtMs: NOW - 60_000 },
				}),
		});
		const verdicts = Object.fromEntries(
			await Promise.all(
				candidates.map(async (candidate) => [
					candidate.provider,
					await prepaidVerdict(candidate, {
						observe: ledger,
						now: () => NOW,
						publicRepository: true,
					}),
				]),
			),
		);
		assert.equal(verdicts.agent37?.eligible, true);
		assert.equal(verdicts.blacksmith?.eligible, true);
		assert.equal(verdicts.depot?.eligible, true);
		assert.deepEqual(verdicts.jog, {
			eligible: false,
			why: "public-repository",
		});
		assert.deepEqual(verdicts.boat, {
			eligible: false,
			why: "observer-failed",
		});
		assert.deepEqual(ledgerLabels(config), [BLACKSMITH, DEPOT]);
	});
});

describe("provider ledger", () => {
	it("reads a ledger and refuses another month or a malformed one", () => {
		assert.deepEqual(
			parseProviderLedger(ledgerText({ [DEPOT]: { minutes: 3 } })),
			{
				month: "2026-12",
				observedAtMs: NOW,
				labels: { [DEPOT]: { minutes: 3 } },
			},
		);
		assert.equal(parseProviderLedger("not json"), undefined);
		assert.equal(
			parseProviderLedger(ledgerText({ [DEPOT]: { minutes: -1 } })),
			undefined,
		);
		assert.throws(() =>
			ledgerObservation(
				byProvider("depot"),
				{ month: "2026-11", observedAtMs: NOW, labels: {} },
				NOW,
			),
		);
	});

	it("subtracts used minutes and a reserve per concurrent slot", () => {
		const depot = byProvider("depot");
		const observation = ledgerObservation(
			depot,
			{
				month: "2026-12",
				observedAtMs: NOW,
				labels: { [DEPOT]: { minutes: 500 } },
			},
			NOW,
		);
		assert.equal(
			observation.minutesRemaining,
			2000 - 500 - 4 * LEDGER_RESERVE_MINUTES_PER_SLOT,
		);
		assert.equal(
			ledgerObservation(
				depot,
				{
					month: "2026-12",
					observedAtMs: NOW,
					labels: { [DEPOT]: { minutes: 1999 } },
				},
				NOW,
			).minutesRemaining,
			0,
		);
	});

	it("counts whole minutes on exactly one label", () => {
		assert.equal(
			jobMinutes(
				job(DEPOT, "2026-12-15T10:00:00Z", "2026-12-15T10:02:01Z"),
				DEPOT,
				NOW,
			),
			3,
		);
		assert.equal(jobMinutes(job(DEPOT, "2026-12-15T11:59:30Z"), DEPOT, NOW), 1);
		assert.equal(
			jobMinutes(
				job(BLACKSMITH, "2026-12-15T10:00:00Z", "2026-12-15T10:01:00Z"),
				DEPOT,
				NOW,
			),
			undefined,
		);
	});

	it("advances its cursor only over finished runs and restarts each month", async () => {
		const pages = {
			runs: {
				workflow_runs: [
					{ id: 12, status: "completed" },
					{ id: 11, status: "in_progress" },
					{ id: 10, status: "completed" },
					{ id: 9, status: "completed" },
				],
			},
			"9": {
				jobs: [job(DEPOT, "2026-12-15T09:00:00Z", "2026-12-15T09:05:00Z")],
			},
			"10": {
				jobs: [job(DEPOT, "2026-12-15T10:00:00Z", "2026-12-15T10:10:00Z")],
			},
			"11": { jobs: [job(DEPOT, "2026-12-15T11:50:00Z")] },
			"12": {
				jobs: [job(BLACKSMITH, "2026-12-15T11:00:00Z", "2026-12-15T11:04:00Z")],
			},
		} satisfies Record<string, JsonValue>;
		const read = async (path: string): Promise<JsonValue> => {
			if (path.includes("/actions/runs?")) return pages.runs;
			const id = /runs\/(\d+)\/jobs/u.exec(path)?.[1] ?? "";
			return (
				Object.entries(pages).find(([key]) => key === id)?.[1] ?? {
					jobs: [],
				}
			);
		};
		const previous = JSON.stringify({
			v: 1,
			kind: PROVIDER_LEDGER_KIND,
			month: "2026-12",
			observedAtMs: NOW - 3_600_000,
			labels: {},
			cursor: { runId: 8, settled: { [DEPOT]: 7 }, lastPickupAtMs: {} },
		});
		const scan = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [BLACKSMITH, DEPOT],
			previous,
			nowMs: NOW,
		});
		assert.equal(scan.complete, true);
		assert.equal(scan.state.cursorRunId, 10);
		assert.deepEqual(scan.state.settled, { [DEPOT]: 22 });
		assert.deepEqual(scan.minutes, { [BLACKSMITH]: 4, [DEPOT]: 32 });
		const written = JSON.parse(ledgerMessage(scan, NOW));
		assert.equal(written.observedAtMs, NOW);
		assert.deepEqual(
			parseProviderLedger(ledgerMessage(scan, NOW))?.labels[DEPOT],
			{
				minutes: 32,
				lastPickupAtMs: Date.parse("2026-12-15T11:50:00Z"),
			},
		);
		assert.equal(
			ledgerState(previous, Date.parse("2027-01-01T00:30:00Z")).cursorRunId,
			0,
		);
		const partial = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [DEPOT],
			previous,
			nowMs: NOW,
			maxRuns: 2,
		});
		assert.equal(partial.complete, false);
		assert.equal(JSON.parse(ledgerMessage(partial, NOW)).observedAtMs, 0);
	});
});

describe("on-demand provider capacity", () => {
	const depot = byProvider("depot");
	const runnersPage = { total_count: 0, runners: [] };
	const runsPage = (runs: JsonValue[]) => ({ workflow_runs: runs });

	it("counts free slots from jobs still queued or running on the label", () => {
		const seen = [
			{ runId: 1, labels: [DEPOT], createdAtMs: NOW - 10_000 },
			{
				runId: 1,
				labels: [DEPOT],
				createdAtMs: NOW - 10_000,
				startedAtMs: NOW - 5_000,
			},
			{
				runId: 1,
				labels: [DEPOT],
				createdAtMs: NOW - 10_000,
				startedAtMs: NOW - 9_000,
				completedAtMs: NOW - 1_000,
			},
		];
		assert.equal(onDemandSlots(seen, DEPOT, 4), 2);
		assert.equal(onDemandSlots(seen, DEPOT, 1), 0);
	});

	const ladder = (observe: Parameters<typeof prepaidVerdict>[1]["observe"]) =>
		selfHostedLadder({
			read: async (path) =>
				path.includes("/runners") ? runnersPage : runsPage([]),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: undefined,
			candidates: [depot],
			limits: { maxWaitSeconds: 120, maxQueued: 4 },
			publicRepository: true,
			observePrepaid: observe,
		});

	it("routes to an on-demand provider with included minutes and a recent pickup", async () => {
		const decision = await ladder(
			providerLedgerObserver({
				now: () => NOW,
				readLedger: async () =>
					ledgerText({
						[DEPOT]: { minutes: 10, lastPickupAtMs: NOW - 3_600_000 },
					}),
			}),
		);
		assert.equal(decision?.runner, DEPOT);
		assert.equal(decision?.tier, "external");
	});

	it("refuses one no runner has picked a job up on, or with no ledger", async () => {
		assert.equal(
			await ladder(
				providerLedgerObserver({
					now: () => NOW,
					readLedger: async () => ledgerText({ [DEPOT]: { minutes: 10 } }),
				}),
			),
			undefined,
		);
		assert.equal(
			await ladder(
				providerLedgerObserver({
					now: () => NOW,
					readLedger: async () => undefined,
				}),
			),
			undefined,
		);
		assert.equal(await ladder(undefined), undefined);
	});
});
