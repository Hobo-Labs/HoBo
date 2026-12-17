import { expect, it } from "vitest";
import { createReleaseObserver } from "../../src/telemetry/observer.js";
import { createReleaseWatch } from "../../src/telemetry/watch.js";

const prior = {
	version: "1",
	revision: "old",
	promotionId: "p1",
	ciRun: "1",
	commit: "a".repeat(40),
	digest: `sha256:${"b".repeat(64)}`,
};
const target = {
	tenant: "one",
	service: "cart",
	environment: "production",
	project: "shipping",
	deployment: {
		stationId: "s",
		yardId: "y",
		campId: "c",
		provider: "aws",
		region: "east",
		baseline: prior,
		candidate: {
			...prior,
			revision: "new",
			promotionId: "p2",
			digest: `sha256:${"c".repeat(64)}`,
		},
	},
};
const policy = {
	limit: 0.1,
	subject: "sre",
	cwd: "/work",
	severity: "ticket",
	maintenance: () => false,
	notify: async () => {},
} as const;
const request = {
	tenant: "one",
	subject: "sre",
	cwd: "/work",
	camp: "c",
	after: 0,
	limit: 25,
	signal: new AbortController().signal,
};
function watches() {
	return [
		createReleaseWatch(
			{ ...target, layer: "application", metric: "errors" },
			policy,
		),
		createReleaseWatch(
			{ ...target, layer: "infrastructure", metric: "health" },
			{ ...policy, limit: 0.95 },
		),
		createReleaseWatch(
			{ ...target, layer: "control", metric: "reconciliation" },
			policy,
		),
	] as const;
}

it("replays a release, separates ambiguous pressure, and requests recovery verification once after sustained clean evidence", async () => {
	const sources = watches();
	const queue = new Map<string, string>();
	const observer = () =>
		createReleaseObserver(...sources, async (event) => {
			queue.set(event.key, `${event.transition}-${event.signal}`);
		});
	for (let minute = 1; minute <= 20; minute++) {
		const atMs = minute * 60000;
		const ctx = { tenant: "one", now: () => atMs };
		for (const source of sources) {
			const sample = {
				atMs,
				attributes: {},
				traffic: 100,
				unit: source.layer === "control" ? "s" : "1",
				value: source.layer === "infrastructure" ? 1 : 0,
			};
			await source.baseline(sample, ctx);
			const failed =
				(source.layer === "application" && minute >= 6 && minute <= 10) ||
				(source.layer === "infrastructure" && minute >= 8 && minute <= 10);
			await source.candidate(
				{ ...sample, value: failed ? 1 - sample.value : sample.value },
				ctx,
			);
			if (minute >= 5) await source.evaluate(ctx);
		}
	}
	const worker = observer();
	const release = await worker.releases({ ...request, limit: 1 });
	expect(release.more).toBe(true);
	expect(release.rows[0]?.state).toBe("healthy");
	const changes = await worker.incidents(request);
	expect(changes.rows.map((row) => row.state)).toEqual([
		"unhealthy",
		"unhealthy",
		"healthy",
	]);
	expect(queue.size).toBe(0);
	const checkpoint = await worker.dispatch(request);
	await observer().dispatch(request);
	expect([...queue.values()]).toEqual([
		"investigate-application",
		"escalate-mixed",
		"verify-recovery-mixed",
	]);
	expect(
		(await observer().dispatch({ ...request, after: checkpoint.after }))
			.delivered,
	).toBe(0);
	await expect(
		worker.incidents({ ...request, tenant: "other" }),
	).rejects.toThrow();
	await expect(
		worker.releases({ ...request, signal: AbortSignal.abort() }),
	).rejects.toThrow();
	const other = createReleaseWatch(
		{ ...target, environment: "stage", layer: "application", metric: "errors" },
		policy,
	);
	expect(() =>
		createReleaseObserver(other, sources[1], sources[2], async () => {}),
	).toThrow("Incompatible");
});
