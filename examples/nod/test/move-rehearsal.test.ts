import { beforeAll, expect, it } from "vitest";
import { rehearseMoveReturn } from "../src/move-rehearsal.mts";

type Result = Awaited<ReturnType<typeof rehearseMoveReturn>>;

let result: Result;
beforeAll(async () => {
	result = await rehearseMoveReturn();
});

function rehearsed(name: string) {
	const found = result.cases.find((entry) => entry.case === name);
	if (!found) throw new Error(`No rehearsal named ${name}`);
	const [before] = found.inventory.before;
	const [source, destination, recovered] = found.inventory.after;
	return { ...found, before, source, destination, recovered };
}

const steps = (entry: Pick<Result["cases"][number], "trace">) =>
	entry.trace.map(({ step, detail }) => (detail ? `${step}: ${detail}` : step));

it("keeps the source serving every record when readiness fails before activation", () => {
	const entry = rehearsed("failed-readiness");
	expect(steps(entry)).toEqual([
		"move-started",
		"readiness-failed",
		"decision: review-source-return",
		"source-reopened",
	]);
	expect(entry.destination).toEqual({ ...entry.before, copy: "destination" });
	expect(entry.sourceAcceptsWrites).toBe(true);
	expect(entry.lastVerifiedRecord).toEqual(entry.before?.lastRecord);
	expect(entry.source?.lastRecord.number).toBe(5);
	expect(entry.report).toMatchObject({
		lostWrites: [],
		activeSchedulers: 1,
		actions: { missed: [], unexpected: [] },
		inaccessible: { lowerMs: 3_000, upperMs: 5_000 },
	});
});

it.each(["failed-after-write", "interrupted-recovery", "operator-access-lost"])(
	"recovers the destination write and never reopens the source in %s",
	(name) => {
		const entry = rehearsed(name);
		expect(entry.passed).toBe(true);
		expect(entry.sourceAcceptsWrites).toBe(false);
		expect(entry.source).toEqual(entry.before);
		expect(entry.lastVerifiedRecord).toEqual(entry.destination?.lastRecord);
		expect(entry.lastVerifiedRecord).toMatchObject({
			number: 4,
			digest: entry.trace.find(
				({ step }) => step === "destination-write-confirmed",
			)?.detail,
		});
		expect(entry.recovered?.lastRecord.number).toBe(5);
		expect(entry.report).toMatchObject({
			failures: [],
			unmeasured: ["vaultReadable"],
			acknowledgedWrites: 5,
			lostWrites: [],
			activeSchedulers: 1,
			actions: { missed: [], unexpected: [] },
		});
	},
);

it("resumes a recovery interrupted while checking the copy and again before the switch", () => {
	const entry = rehearsed("interrupted-recovery");
	expect(entry.outcome).toBe("interrupted, interrupted, recovered");
	expect(steps(entry).slice(-6)).toEqual([
		"decision: review-destination-recovery",
		"recovery-interrupted",
		"decision: review-destination-recovery",
		"recovery-interrupted",
		"decision: review-destination-recovery",
		"recovery-completed",
	]);
});

it("changes nothing while operator access is lost, then recovers once it returns", () => {
	const entry = rehearsed("operator-access-lost");
	expect(entry.outcome).toBe("held unchanged, recovered");
	expect(steps(entry).slice(-4)).toEqual([
		"operator-access-lost",
		"operator-access-restored",
		"decision: review-destination-recovery",
		"recovery-completed",
	]);
});

it("stops with every writer closed when no copy holds the last confirmed record", () => {
	const entry = rehearsed("unknown-state");
	expect(entry).toMatchObject({
		outcome: "held unchanged",
		sourceAcceptsWrites: false,
		lastVerifiedRecord: null,
		decision: { reason: "writer-or-snapshot-state-unverified" },
		report: {
			verdict: "failed",
			lostWrites: [entry.report.lastCommitted],
			activeSchedulers: 0,
			actions: { missed: ["reminder-2"], unexpected: [] },
		},
	});
	expect(entry.recovered).toBeUndefined();
});

it("reports only step names, counts, prices and digests", () => {
	expect(result).toMatchObject({ passed: true, clock: "simulated" });
	expect(JSON.stringify(result)).not.toMatch(
		/nod-rehearsal-|\/|source record|destination record|synthetic/u,
	);
});
