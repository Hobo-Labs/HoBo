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
