import { expect, it } from "vitest";
import {
	IncidentStream,
	type OperationalFact,
	projectOperations,
} from "../src/operations/incident.js";

const scope = { tenant: "first", project: "store", environment: "main" };
const vulnerable = `sha256:${"1".repeat(64)}`;
const patched = `sha256:${"2".repeat(64)}`;
const grant = () => true;
function release(
	seq: number,
	revision: string,
	digest: string,
): OperationalFact {
	const deploymentId = `deployment-${revision}`;
	return {
		...scope,
		seq,
		at: seq,
		kind: "release",
		release: {
			revision,
			deployment: {
				deploymentId,
				status: "deployed",
				decisions: [],
				resources: {},
				bindleHash: revision,
			},
			topology: {
				deploymentId,
				bindleHash: revision,
				nodes: ["web", "db", "worker"].map((id) => ({
					id,
					kind: "resource",
					label: "private-host.example.invalid",
				})),
				edges: [
					{ kind: "binding", from: "web", to: "db" },
					{ kind: "binding", from: "worker", to: "db" },
				],
			},
			services: ["web", "worker", "db"].map((node) => ({
				node,
				imageDigest: digest,
				owner: "maintainer",
				routes: node === "web" ? ["home"] : [],
				storage: node === "db" ? ["orders"] : [],
			})),
		},
	};
}
function probe(
	seq: number,
	node: string,
	healthy: boolean,
	revision = "one",
): OperationalFact {
	return {
		...scope,
		kind: "probe",
		seq,
		at: seq,
		probe: { node, revision, healthy, verified: true },
	};
}

it("attributes a failed private dependency to ingress and reconstructs the right revision on replay", () => {
	const events: OperationalFact[] = [
		release(1, "one", vulnerable),
		probe(2, "db", false),
		probe(3, "web", true),
		probe(4, "worker", true),
		{
			...scope,
			kind: "notice",
			at: 5,
			seq: 5,
			notice: {
				advisory: "security-25",
				verified: true,
				affected: [vulnerable],
				fixed: [patched],
			},
		},
		release(6, "two", patched),
		probe(7, "web", true, "two"),
	];
	const original = projectOperations(scope, grant, events, 10, 5);
	const view = projectOperations(
		scope,
		grant,
		[...events, ...events].reverse(),
		10,
		5,
	);
	expect(original).toEqual(view);
	expect(view.services.find((s) => s.id === "web")).toMatchObject({
		health: "healthy",
		affected: true,
		dependencies: ["db"],
		notices: [{ status: "affected" }],
	});
	expect(view.services.find((s) => s.id === "db")).toMatchObject({
		health: "failed",
	});
	expect(view.audit).toHaveLength(3);
	const active = projectOperations(
		scope,
		grant,
		[
			...events,
			{
				...scope,
				tenant: "other",
				kind: "yard",
				seq: 1,
				at: 1,
				readable: false,
			},
		],
		10,
	);
	expect(active.services.find((s) => s.id === "web")?.notices[0]?.status).toBe(
		"fixed",
	);
	expect(active.services.find((s) => s.id === "db")?.notices[0]?.status).toBe(
		"unknown",
	);
	expect(active.audit).toEqual(original.audit);
	expect(JSON.stringify(active)).not.toContain("private-host");
	expect(
		projectOperations(scope, grant, events, 86_500_000).services[0],
	).toMatchObject({ health: "unknown", notices: [{ status: "stale" }] });
	expect(projectOperations(scope, grant, [], 10).partial).toBe(true);
	expect(projectOperations(scope, grant, events.slice(1), 10).partial).toBe(
		true,
	);
	expect(
		projectOperations(
			scope,
			grant,
			[...events, { ...scope, kind: "yard", readable: false, seq: 8, at: 8 }],
			10,
		).partial,
	).toBe(true);
	expect(() => projectOperations(scope, () => false, events, 10)).toThrow(
		/denied/,
	);
});

it("fences duplicate retries, returns cursor gaps and never projects raw request metadata", async () => {
	let calls = 0;
	const stream = new IncidentStream(
		scope,
		{
			async send() {
				calls++;
				return { status: "rejected", code: "capacity" };
			},
		},
		100,
	);
	const row = {
		...scope,
		request: "sensitive-request",
		revision: "one",
		service: "web",
		durationMs: 2,
		ordinal: 1,
		at: 200,
		status: 500,
		body: "sensitive-body",
	};
	for (let ordinal = 1; ordinal <= 10001; ordinal++) {
		if (ordinal === 9999) continue;
		const sample = { ...row, ordinal, at: ordinal };
		await stream.append(sample);
		expect(await stream.append(sample)).toBe(false);
	}
	const latest = stream.read(grant, 0, "one");
	expect(latest.total).toBe(100);
	expect(latest.gaps).toEqual([
		{ from: 1, to: 9900 },
		{ from: 9999, to: 9999 },
	]);
	expect(latest.alerts).toEqual([{ service: "web", status: "failed" }]);
	expect(calls).toBe(1);
	expect(JSON.stringify(latest)).not.toContain("sensitive");
	expect(stream.read(grant, latest.cursor, "one").events).toEqual([]);
	expect(stream.read(grant, 10002, "one").restarted).toBe(true);
	expect(() => stream.read(() => false, 0, "one")).toThrow(/denied/);
	await expect(stream.append({ ...row, tenant: "other" })).rejects.toThrow(
		/Wrong/,
	);
});

it("agrees with the incident visibility model across scope, sequence, health and clock boundaries", () => {
	let observed = 0;
	for (let bits = 0; bits < 64; bits++) {
		const on = (i: number) => Boolean(bits & (1 << i));
		for (const age of [-1, 0, 60000, 60001]) {
			const issued = release(1, "one", vulnerable);
			const reading: OperationalFact = {
				...scope,
				tenant: on(0) ? scope.tenant : "foreign",
				seq: 2,
				at: 12,
				kind: "probe",
				probe: {
					node: "web",
					healthy: true,
					revision: on(1) ? "one" : "two",
					verified: on(2),
				},
			};
			const availability: OperationalFact = {
				...scope,
				kind: "yard",
				seq: 3,
				at: 12,
				readable: on(3),
			};
			if (issued.kind !== "release") throw new Error("Expected release");
			if (!on(4)) issued.release.deployment.status = "rolling-back";
			const result = projectOperations(
				scope,
				grant,
				[availability, reading, issued, reading],
				age + 12,
				on(5) ? 3 : 1,
			);
			const verified =
				result.services.find((s) => s.id === "web")?.health === "healthy";
			expect(verified).toBe(bits === 63 && age >= 0 && age <= 60000);
			if (verified) observed++;
		}
	}
	expect(observed).toBe(2);
});

it("does not report a healthy or fixed workload from stale or conflicting evidence", () => {
	const current = { ...release(1, "one", patched), at: 8 };
	const status = (...events: OperationalFact[]) =>
		projectOperations(scope, grant, [current, ...events], 16).services.find(
			(s) => s.id === "web",
		);
	const prior = { ...probe(2, "web", true), at: 7 };
	const bad = { ...probe(2, "web", false), at: 12 };
	expect(status(prior)?.health).toBe("unknown");
	expect(status(bad, { ...probe(3, "web", true), at: 10 })?.health).toBe(
		"failed",
	);
	expect(status(bad, { ...probe(3, "web", true), at: 12 })?.health).not.toBe(
		"healthy",
	);
	const notice = {
		...scope,
		kind: "notice" as const,
		at: 12,
		seq: 3,
		notice: {
			advisory: "incident",
			verified: true,
			affected: [patched],
			fixed: [],
		},
	};
	const late = {
		...notice,
		seq: 4,
		at: 10,
		notice: { ...notice.notice, affected: [], fixed: [patched] },
	};
	const ok = { ...probe(2, "web", true), at: 11 };
	expect(status(ok, notice, late)?.notices[0]?.status).toBe("affected");
	expect(
		status(ok, notice, {
			...late,
			at: 13,
			notice: { ...late.notice, verified: false },
		})?.notices[0]?.status,
	).toBe("affected");
	expect(() => status(release(2, "one", patched))).toThrow(/revision/);
	expect(
		projectOperations(
			scope,
			grant,
			[current, release(4, "two", patched)],
			16,
			3,
		).partial,
	).toBe(true);
	if (current.kind !== "release") throw new Error("Missing release");
	for (const node of current.release.topology.nodes)
		node.lifecycle = "destroyed";
	expect(status(ok)?.health).toBe("unknown");
});

it("keeps delivery results visible after cursor resume and returns independent event values", async () => {
	const receipt = Promise.withResolvers<void>();
	const stream = new IncidentStream(scope, {
		async send() {
			await receipt.promise;
			return { status: "rejected", code: "capacity" };
		},
	});
	const entry = {
		...scope,
		revision: "one",
		service: "web",
		request: "private",
		status: 500,
		durationMs: 5,
		at: 40,
	};
	await stream.append({ ...entry, ordinal: 1 });
	await stream.append({ ...entry, ordinal: 2 });
	const pending = stream.append({ ...entry, ordinal: 3 });
	const before = stream.read(grant, 0, "one");
	expect(before.alerts[0]?.status).toBe("pending");
	const first = before.events[0];
	if (!first) throw new Error("Expected event");
	first.status = 200;
	expect(stream.read(grant, 0, "one").failures).toBe(3);
	receipt.resolve();
	await pending;
	const resumed = stream.read(grant, before.cursor, "one");
	expect(resumed.events).toEqual([]);
	expect(resumed.alerts[0]?.status).toBe("failed");
});
