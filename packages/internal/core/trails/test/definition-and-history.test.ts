/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { describe, expect, it } from "vitest";
import {
	defineTrail,
	orderTrailSteps,
	stepChecksum,
	TRAIL_DEFINITION_SCHEMA,
	TRAIL_HISTORY_SCHEMA,
	TrailHistoryStore,
	wireTrailPhaseDependencies,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";

function step(id: string, kind: string, extra: JsonObject = {}) {
	return { id, kind, ...extra } as never;
}

function expectRejection(run: () => void, code: string): void {
	expect(run).toThrow(expect.objectContaining({ code }));
}

describe("defineTrail", () => {
	it("parses a step-based trail and stamps a content hash", () => {
		const trail = defineTrail({
			id: "t1",
			version: "1.0.0",
			steps: [step("s1", "schema")],
		});
		expect(trail.schemaVersion).toBe(TRAIL_DEFINITION_SCHEMA);
		expect(trail.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
		expect(Object.isFrozen(trail)).toBe(true);
		expect(Object.isFrozen(trail.steps)).toBe(true);
	});

	it("parses a recipe-only trail with no steps", () => {
		const trail = defineTrail({
			id: "t1",
			version: "1.0.0",
			recipeList: ["identity.continuous"],
		});
		expect(trail.steps).toEqual([]);
		expect(trail.recipeList).toEqual(["identity.continuous"]);
	});

	it("omits recipeList entirely when empty", () => {
		const trail = defineTrail({
			id: "t1",
			version: "1.0.0",
			steps: [step("s1", "schema")],
		});
		expect(Object.hasOwn(trail, "recipeList")).toBe(false);
	});

	it("requires an id and a version", () => {
		for (const input of [
			{ version: "1.0.0", steps: [step("s1", "schema")] },
			{ id: "t1", steps: [step("s1", "schema")] },
			{ id: "", version: "1.0.0", steps: [step("s1", "schema")] },
		]) {
			expectRejection(
				() => defineTrail(input as never),
				"trail-definition-invalid",
			);
		}
	});

	it("requires either steps or a recipe list", () => {
		expectRejection(
			() => defineTrail({ id: "t1", version: "1.0.0" } as never),
			"trail-definition-empty",
		);
		expectRejection(
			() =>
				defineTrail({
					id: "t1",
					version: "1.0.0",
					steps: [],
					recipeList: [],
				} as never),
			"trail-definition-empty",
		);
	});

	it("requires a step to name an id and a kind", () => {
		expectRejection(
			() =>
				defineTrail({
					id: "t1",
					version: "1.0.0",
					steps: [step("", "schema")],
				}),
			"trail-step-invalid",
		);
		expectRejection(
			() =>
				defineTrail({
					id: "t1",
					version: "1.0.0",
					steps: [{ id: "s1" } as never],
				}),
			"trail-step-invalid",
		);
	});

	it("refuses a dependency on a step that does not exist", () => {
		expectRejection(
			() =>
				defineTrail({
					id: "t1",
					version: "1.0.0",
					steps: [step("s1", "schema", { dependsOn: ["ghost"] })],
				}),
			"trail-step-dep-missing",
		);
	});

	it("refuses a definition carrying a plaintext secret", () => {
		for (const payload of [
			{ data: { password: "hunter2" } },
			{ data: { apiKey: "abc" } },
			{ data: { api_key: "abc" } },
			{ data: { note: "-----BEGIN RSA PRIVATE KEY-----" } },
			{ description: "set the PRIVATE_KEY here" },
		]) {
			expectRejection(
				() =>
					defineTrail({
						id: "t1",
						version: "1.0.0",
						steps: [step("s1", "schema", payload)],
					}),
				"trail-secret-forbidden",
			);
		}
	});

	it("allows an ordinary description that merely mentions a key by name", () => {
		expect(() =>
			defineTrail({
				id: "t1",
				version: "1.0.0",
				steps: [step("s1", "schema", { data: { keyName: "abc" } })],
			}),
		).not.toThrow();
	});

	it("defaults targets to the wildcard and description to empty", () => {
		const trail = defineTrail({
			id: "t1",
			version: "1.0.0",
			steps: [step("s1", "schema")],
		});
		expect(trail.targets).toEqual(["*"]);
		expect(trail.description).toBe("");
	});

	it("hashes the body, so a changed step changes the hash", () => {
		const base = defineTrail({
			id: "t1",
			version: "1.0.0",
			steps: [step("s1", "schema")],
		});
		const changed = defineTrail({
			id: "t1",
			version: "1.0.0",
			steps: [step("s1", "schema", { description: "now with a description" })],
		});
		expect(changed.contentHash).not.toBe(base.contentHash);
		expect(
			defineTrail({
				id: "t1",
				version: "1.0.0",
				steps: [step("s1", "schema")],
			}).contentHash,
		).toBe(base.contentHash);
	});

	it("carries dependsOnTrails only when supplied", () => {
		expect(
			Object.hasOwn(
				defineTrail({
					id: "t1",
					version: "1.0.0",
					steps: [step("s1", "schema")],
				}),
				"dependsOnTrails",
			),
		).toBe(false);
		expect(
			defineTrail({
				id: "t1",
				version: "1.0.0",
				steps: [step("s1", "schema")],
				dependsOnTrails: ["t0"],
			}).dependsOnTrails,
		).toEqual(["t0"]);
	});
});

describe("wireTrailPhaseDependencies", () => {
	it("makes validation wait for every work step", () => {
		const wired = wireTrailPhaseDependencies([
			step("z-validate", "validation"),
			step("a-schema", "schema"),
			step("b-dual", "continuous-dual-data"),
		]);
		const validation = wired.find((s) => s.id === "z-validate");
		expect(validation?.dependsOn).toEqual(["a-schema", "b-dual"]);
	});

	it("makes cutover wait for validation when validation exists", () => {
		const wired = wireTrailPhaseDependencies([
			step("a-cutover", "cutover"),
			step("b-validate", "validation"),
			step("c-schema", "schema"),
		]);
		expect(wired.find((s) => s.id === "a-cutover")?.dependsOn).toEqual([
			"b-validate",
		]);
	});

	it("makes cutover wait for the work directly when there is no validation", () => {
		const wired = wireTrailPhaseDependencies([
			step("a-cutover", "cutover"),
			step("b-schema", "schema"),
		]);
		expect(wired.find((s) => s.id === "a-cutover")?.dependsOn).toEqual([
			"b-schema",
		]);
	});

	it("leaves cutover alone when there is nothing to gate on", () => {
		const wired = wireTrailPhaseDependencies([step("a-cutover", "cutover")]);
		expect(wired[0]?.dependsOn).toBeUndefined();
	});

	it("leaves validation alone when there is no work", () => {
		const wired = wireTrailPhaseDependencies([
			step("a-validate", "validation"),
		]);
		expect(wired[0]?.dependsOn).toBeUndefined();
	});

	it("preserves an author's explicit dependencies alongside the wired ones", () => {
		const wired = wireTrailPhaseDependencies([
			step("a-schema", "schema"),
			step("b-validate", "validation", { dependsOn: ["a-schema"] }),
		]);
		expect(wired.find((s) => s.id === "b-validate")?.dependsOn).toEqual([
			"a-schema",
		]);
	});

	it("never makes a step depend on itself", () => {
		const wired = wireTrailPhaseDependencies([
			step("a", "validation"),
			step("b", "schema"),
		]);
		for (const s of wired) {
			expect(s.dependsOn ?? [], s.id).not.toContain(s.id);
		}
	});

	it("treats every work kind as work", () => {
		const kinds = [
			"schema",
			"data-transform",
			"continuous-dual-data",
			"identity-continuous",
			"junction-rebind",
			"secretless-reresolve",
			"custom",
			"compose",
		];
		const wired = wireTrailPhaseDependencies([
			step("z-validate", "validation"),
			...kinds.map((kind, index) => step(`w${index}`, kind)),
		]);
		expect(wired.find((s) => s.id === "z-validate")?.dependsOn).toHaveLength(
			kinds.length,
		);
	});

	it("leaves an unrelated kind untouched", () => {
		const wired = wireTrailPhaseDependencies([step("a", "schema")]);
		expect(wired[0]?.dependsOn).toBeUndefined();
	});
});

describe("orderTrailSteps", () => {
	it("orders by dependency, not alphabetically", () => {
		const ordered = orderTrailSteps([
			step("z-first", "schema"),
			step("a-second", "validation"),
		]);
		expect(ordered.map((s) => s.id)).toEqual(["z-first", "a-second"]);
	});

	it("puts a full phase sequence in phase order", () => {
		const ordered = orderTrailSteps([
			step("cut", "cutover"),
			step("val", "validation"),
			step("dual", "continuous-dual-data"),
			step("schema", "schema"),
		]);
		const position = (id: string) => ordered.findIndex((s) => s.id === id);
		expect(ordered.map((s) => s.id).sort()).toEqual([
			"cut",
			"dual",
			"schema",
			"val",
		]);
		expect(position("schema")).toBeLessThan(position("val"));
		expect(position("dual")).toBeLessThan(position("val"));
		expect(position("val")).toBeLessThan(position("cut"));
	});

	it("is deterministic for independent steps", () => {
		const steps = [
			step("b", "schema"),
			step("a", "schema"),
			step("c", "schema"),
		];
		expect(orderTrailSteps(steps).map((s) => s.id)).toEqual(["a", "b", "c"]);
		expect(orderTrailSteps([...steps].reverse()).map((s) => s.id)).toEqual([
			"a",
			"b",
			"c",
		]);
	});

	it("throws on a cycle", () => {
		expectRejection(
			() =>
				orderTrailSteps([
					step("a", "schema", { dependsOn: ["b"] }),
					step("b", "schema", { dependsOn: ["a"] }),
				]),
			"trail-cycle",
		);
	});

	it("throws on a dependency that is not in the step set", () => {
		expectRejection(
			() => orderTrailSteps([step("a", "schema", { dependsOn: ["ghost"] })]),
			"trail-step-dep-missing",
		);
	});

	it("handles an empty step list", () => {
		expect(orderTrailSteps([])).toEqual([]);
	});

	it("returns a frozen order", () => {
		expect(Object.isFrozen(orderTrailSteps([step("a", "schema")]))).toBe(true);
	});
});

describe("TrailHistoryStore", () => {
	const entry = (overrides: JsonObject = {}) =>
		({
			trailId: "t1",
			stepId: "s1",
			target: "prod",
			tenant: "acme",
			checksum: "sha256:a",
			status: "applied",
			appliedAt: "2026-08-08T00:00:00.000Z",
			...overrides,
		}) as never;

	it("records an entry and stamps the schema version", () => {
		const store = new TrailHistoryStore();
		const recorded = store.record(entry());
		expect(recorded.schemaVersion).toBe(TRAIL_HISTORY_SCHEMA);
		expect(Object.isFrozen(recorded)).toBe(true);
	});

	it("is idempotent for the same step and checksum", () => {
		const store = new TrailHistoryStore();
		const first = store.record(entry());
		const second = store.record(entry());
		expect(second).toBe(first);
		expect(store.list()).toHaveLength(1);
	});

	it("refuses a re-record whose checksum changed", () => {
		const store = new TrailHistoryStore();
		store.record(entry());
		expectRejection(
			() => store.record(entry({ checksum: "sha256:b" })),
			"trail-history-checksum",
		);
	});

	it("scopes a row by trail, step, target and tenant together", () => {
		const store = new TrailHistoryStore();
		store.record(entry());
		for (const override of [
			{ trailId: "t2" },
			{ stepId: "s2" },
			{ target: "staging" },
			{ tenant: "beta" },
		]) {
			store.record(entry({ ...override, checksum: "sha256:z" }));
		}
		expect(store.list()).toHaveLength(5);
	});

	it("reports applied and baseline rows as applied, and nothing else", () => {
		const store = new TrailHistoryStore();
		store.record(entry({ stepId: "applied-step" }));
		store.baseline(entry({ stepId: "baseline-step", status: undefined }));
		store.record(entry({ stepId: "failed-step", status: "failed" }));

		expect(store.isApplied("t1", "applied-step", "prod", "acme")).toBe(true);
		expect(store.isApplied("t1", "baseline-step", "prod", "acme")).toBe(true);
		expect(store.isApplied("t1", "failed-step", "prod", "acme")).toBe(false);
		expect(store.isApplied("t1", "never-run", "prod", "acme")).toBe(false);
	});

	it("does not report a row from another target or tenant as applied", () => {
		const store = new TrailHistoryStore();
		store.record(entry());
		expect(store.isApplied("t1", "s1", "staging", "acme")).toBe(false);
		expect(store.isApplied("t1", "s1", "prod", "beta")).toBe(false);
	});

	it("filters the listing by each key independently and together", () => {
		const store = new TrailHistoryStore();
		store.record(entry());
		store.record(entry({ tenant: "beta" }));
		store.record(entry({ target: "staging" }));
		store.record(entry({ trailId: "t2" }));

		expect(store.list({ tenant: "acme" })).toHaveLength(3);
		expect(store.list({ target: "prod" })).toHaveLength(3);
		expect(store.list({ trailId: "t1" })).toHaveLength(3);
		expect(store.list({ tenant: "acme", trailId: "t2" })).toHaveLength(1);
		expect(store.list()).toHaveLength(4);
		expect(store.list({})).toHaveLength(4);
	});

	it("baselines a step so it is skipped without running", () => {
		const store = new TrailHistoryStore();
		const baselined = store.baseline(entry({ status: undefined }));
		expect(baselined.status).toBe("baseline");
		expect(store.isApplied("t1", "s1", "prod", "acme")).toBe(true);
	});

	it("repairs an existing row in place with a new checksum", () => {
		const store = new TrailHistoryStore();
		store.record(entry());
		const repaired = store.repair(entry({ checksum: "sha256:new" }));
		expect(repaired.status).toBe("repaired");
		expect(repaired.checksum).toBe("sha256:new");
		expect(store.list()).toHaveLength(1);
	});

	it("repairs a row that does not exist yet by inserting it", () => {
		const store = new TrailHistoryStore();
		const repaired = store.repair(entry());
		expect(repaired.status).toBe("repaired");
		expect(store.list()).toHaveLength(1);
	});

	it("does not report a repaired row as applied", () => {
		const store = new TrailHistoryStore();
		store.repair(entry());
		expect(store.isApplied("t1", "s1", "prod", "acme")).toBe(false);
	});

	it("returns a frozen listing", () => {
		const store = new TrailHistoryStore();
		store.record(entry());
		expect(Object.isFrozen(store.list())).toBe(true);
	});
});

describe("stepChecksum", () => {
	it("is stable for the same step and differs for a changed one", () => {
		const a = stepChecksum({ id: "s1", kind: "schema" });
		expect(stepChecksum({ id: "s1", kind: "schema" })).toBe(a);
		expect(stepChecksum({ id: "s1", kind: "data-transform" })).not.toBe(a);
	});

	it("is prefixed and hex-encoded", () => {
		expect(stepChecksum({ id: "s1", kind: "schema" })).toMatch(
			/^sha256:[a-f0-9]{64}$/u,
		);
	});
});
