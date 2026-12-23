import { expect, it } from "vitest";
import { parseMoveRecord } from "../src/_generated/cue/nod_move/parse.ts";
import type { MoveRecord } from "../src/_generated/cue/nod_move/types.ts";
import { reportMove, summarizeMoveProbes } from "../src/move-evidence.mts";

it("brackets a measured move interruption between consecutive outside probes", () => {
	expect(
		summarizeMoveProbes(
			"0,reachable\n1000,unreachable\n2000,unreachable\n3000,reachable\n",
		),
	).toEqual({
		probes: 4,
		status: "interruption-observed",
		failedProbes: 2,
		downtimeLowerMs: 1000,
		downtimeUpperMs: 3000,
	});
});

it("keeps incomplete or repeated interruptions distinct from no failed probes", () => {
	expect(summarizeMoveProbes("0,reachable\n1000,reachable").status).toBe(
		"no-failed-probe",
	);
	expect(
		summarizeMoveProbes("0,reachable\n1000,unreachable\n2000,unreachable"),
	).toEqual({
		probes: 3,
		status: "interruption-unbounded",
		failedProbes: 2,
		downtimeLowerMs: 1000,
	});
	expect(summarizeMoveProbes("0,unreachable\n1000,reachable").status).toBe(
		"interruption-unbounded",
	);
	expect(
		summarizeMoveProbes(
			"0,reachable\n1000,unreachable\n2000,unreachable\n3000,reachable\n4000,unreachable\n5000,reachable",
		),
	).toEqual({
		probes: 6,
		status: "multiple-interruptions",
		failedProbes: 3,
		downtimeLowerMs: 1000,
		downtimeUpperMs: 5000,
	});
	expect(() => summarizeMoveProbes("0,reachable\n0,unreachable")).toThrow(
		/ordered/u,
	);
	expect(() =>
		summarizeMoveProbes("0,reachable\n1000,expected-but-unobserved"),
	).toThrow(/reachability/u);
});

const write = (letter: string) => `sha256:${letter.repeat(64)}`;
const probes =
	"0,reachable\n1000,unreachable\n2000,unreachable\n3000,reachable";
const writes: MoveRecord["writes"] = {
	acknowledged: [write("b"), write("a")],
	readBack: [write("a"), write("b")],
};
const record: MoveRecord = {
	approvedDowntimeMs: 3_000,
	transferredBytes: 1_000,
	writes,
	workspace: { source: write("c"), destination: write("c") },
	vaultReadable: true,
	activeSchedulers: 1,
	actions: { due: ["first", "second"], ran: ["first"] },
	overlap: {
		elapsedMs: 5_400_000,
		sourceMicrosPerHour: 7_001,
		destinationMicrosPerHour: 9_000,
	},
};
const report = (observations: string, input: MoveRecord) =>
	reportMove(observations, parseMoveRecord(input));
const unmeasuredRecord: MoveRecord = {
	approvedDowntimeMs: null,
	transferredBytes: null,
	writes: null,
	workspace: null,
	vaultReadable: null,
	activeSchedulers: null,
	actions: null,
	overlap: null,
};

it("passes a fully measured move and still reports the missed action", () => {
	expect(report(probes, record)).toEqual({
		verdict: "passed",
		failures: [],
		unmeasured: [],
		inaccessible: {
			probes: 4,
			status: "interruption-observed",
			lowerMs: 1000,
			upperMs: 3000,
		},
		approvedDowntimeMs: 3000,
		transferredBytes: 1000,
		acknowledgedWrites: 2,
		lastCommitted: write("a"),
		lostWrites: [],
		workspaceMatches: true,
		vaultReadable: true,
		activeSchedulers: 1,
		actions: { missed: ["second"], unexpected: [] },
		overlapCost: {
			elapsedMs: 5_400_000,
			sourceMicros: 10_502,
			destinationMicros: 13_500,
			totalMicros: 24_002,
		},
	});
});

it.each<[string, Partial<MoveRecord>, object]>([
	[
		"lostWrites",
		{ writes: { ...writes, readBack: [write("a")] } },
		{ lostWrites: [write("b")] },
	],
	["inaccessible", { approvedDowntimeMs: 2_999 }, {}],
	["inaccessible", { approvedDowntimeMs: 999 }, {}],
	[
		"workspaceMatches",
		{ workspace: { source: write("c"), destination: write("d") } },
		{ workspaceMatches: false },
	],
	["vaultReadable", { vaultReadable: false }, {}],
	["activeSchedulers", { activeSchedulers: 2 }, {}],
	["activeSchedulers", { activeSchedulers: 0 }, {}],
	[
		"actions.unexpected",
		{ actions: { due: ["first"], ran: ["first", "first"] } },
		{ actions: { missed: [], unexpected: ["first"] } },
	],
])("fails a move on %s given %j", (id, change, measured) => {
	const result = report(probes, { ...unmeasuredRecord, ...change });
	expect(result).toMatchObject({ verdict: "failed", ...measured });
	expect(result.failures.map((failure) => failure.id)).toEqual([id]);
});

it("accepts a recurring action that ran as often as it was due", () => {
	const actions = {
		due: ["hourly", "hourly", "daily"],
		ran: ["hourly", "daily", "hourly"],
	};
	expect(report(probes, { ...record, actions })).toMatchObject({
		verdict: "passed",
		actions: { missed: [], unexpected: [] },
	});
});

it("reports what was not measured as unknown and withholds a pass", () => {
	const result = report("0,reachable\n1000,reachable", unmeasuredRecord);
	expect(result).toMatchObject({
		verdict: "incomplete",
		failures: [],
		inaccessible: { lowerMs: "unknown", upperMs: "unknown" },
		lostWrites: "unknown",
		lastCommitted: "unknown",
		overlapCost: "unknown",
	});
	expect(result.unmeasured).toEqual([
		"acknowledgedWrites",
		"actions.missed",
		"actions.unexpected",
		"activeSchedulers",
		"approvedDowntimeMs",
		"inaccessible.upperMs",
		"lastCommitted",
		"lostWrites",
		"overlapCost",
		"transferredBytes",
		"vaultReadable",
		"workspaceMatches",
	]);
	expect(report(probes, { ...record, transferredBytes: null })).toMatchObject({
		verdict: "incomplete",
		unmeasured: ["transferredBytes"],
	});
});

it("leaves the overlap cost unknown until both hosts have a price", () => {
	expect(
		report(probes, {
			...record,
			overlap: {
				elapsedMs: 5_400_000,
				sourceMicrosPerHour: 7_001,
				destinationMicrosPerHour: null,
			},
		}),
	).toMatchObject({ verdict: "incomplete", unmeasured: ["overlapCost"] });
});

it("fails an outage that already passed the limit before it ended", () => {
	const result = report("0,reachable\n1000,unreachable\n9000,unreachable", {
		...record,
		approvedDowntimeMs: 7_999,
	});
	expect(result.verdict).toBe("failed");
	expect(result.unmeasured).toEqual(["inaccessible.upperMs"]);
});

it("refuses a record that carries conversation content", () => {
	expect(() => parseMoveRecord({ ...record, conversation: "private" })).toThrow(
		/additional propert/u,
	);
});
