import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import {
	createStatusPageProjection,
	DEFAULT_FRESHNESS_BUDGET_MS,
	type IncidentRecord,
	type MaintenanceRecord,
	parseComponentSpec,
	parseStatusScope,
	STATUS_SIGNAL_EVENTS,
	statusEnvelope,
	toStatusPageModel,
} from "../src/index.js";
import {
	compareIncidentsByNewestClosed,
	compareIncidentsByNewestOpened,
	compareMaintenancesByWindowStart,
} from "../src/model.js";

const SCOPE = parseStatusScope({
	kind: "project",
	id: "shop",
	label: "Project shop",
});

const STREAM = "status:test";

function foldWith(
	events: Parameters<ReturnType<typeof createStatusPageProjection>["fold"]>[0],
) {
	const projection = createStatusPageProjection();
	return projection.fold(events).rows["project:shop"];
}

describe("toStatusPageModel", () => {
	it("renders a fresh component as its measured status", () => {
		const row = foldWith([
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.SloMeasured,
				{
					componentId: "kit-web",
					sloName: "availability",
					attainment: 0.9995,
					target: 0.999,
					measuredAt: "2026-08-17T00:00:00.000Z",
				},
				{
					streamId: STREAM,
					seq: 1,
					ts: "2026-08-17T00:00:00.000Z",
					project: "shop",
				},
			),
		]);
		const model = toStatusPageModel(row, {
			scope: SCOPE,
			evaluatedAt: "2026-08-17T00:05:00.000Z",
		});
		expect(model.components).toHaveLength(1);
		expect(model.components[0]?.status).toBe("operational");
		expect(model.overall.indicator).toBe("none");
		expect(model.overall.description).toBe("All systems operational");
	});

	it("forces stale components to unknown — never stale operational", () => {
		const row = foldWith([
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.SloMeasured,
				{
					componentId: "kit-web",
					sloName: "availability",
					attainment: 1,
					target: 0.999,
					measuredAt: "2026-08-17T00:00:00.000Z",
				},
				{
					streamId: STREAM,
					seq: 1,
					ts: "2026-08-17T00:00:00.000Z",
					project: "shop",
				},
			),
		]);
		const staleAt = new Date(
			Date.parse("2026-08-17T00:00:00.000Z") + DEFAULT_FRESHNESS_BUDGET_MS + 1,
		).toISOString();
		const model = toStatusPageModel(row, {
			scope: SCOPE,
			evaluatedAt: staleAt,
		});
		expect(model.components[0]?.status).toBe("unknown");
		expect(model.components[0]?.delayed).toBe(true);
		expect(model.components[0]?.attainment).toBeUndefined();
		expect(model.overall.indicator).toBe("unknown");
		expect(model.overall.description).toBe("Status delayed / unknown");
		expect(model.freshness.staleComponentIds).toEqual(["kit-web"]);
	});

	it("renders declared components with no signals as unknown", () => {
		const model = toStatusPageModel(undefined, {
			scope: SCOPE,
			evaluatedAt: "2026-08-17T00:00:00.000Z",
			declaredComponents: [
				parseComponentSpec({ id: "kit-web", label: "web", kind: "app-kit" }),
			],
		});
		expect(model.components[0]?.status).toBe("unknown");
		expect(model.overall.indicator).toBe("unknown");
	});

	it("renders an empty scope as unknown, not an empty green page", () => {
		const model = toStatusPageModel(undefined, {
			scope: SCOPE,
			evaluatedAt: "2026-08-17T00:00:00.000Z",
		});
		expect(model.components).toHaveLength(0);
		expect(model.overall.indicator).toBe("unknown");
	});

	it("overlays active incidents onto affected components", () => {
		const now = "2026-08-17T00:10:00.000Z";
		const row = foldWith([
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.SloMeasured,
				{
					componentId: "kit-web",
					sloName: "availability",
					attainment: 1,
					target: 0.999,
					measuredAt: "2026-08-17T00:09:00.000Z",
				},
				{
					streamId: STREAM,
					seq: 1,
					ts: "2026-08-17T00:09:00.000Z",
					project: "shop",
				},
			),
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.IncidentOpened,
				{
					incidentId: "INC-1",
					title: "Checkout down",
					impact: "critical",
					affectedComponents: ["kit-web", "kit-api"],
					currentStatus: "investigating",
				},
				{
					streamId: STREAM,
					seq: 2,
					ts: "2026-08-17T00:09:30.000Z",
					project: "shop",
				},
			),
		]);
		const model = toStatusPageModel(row, { scope: SCOPE, evaluatedAt: now });
		const web = model.components.find((c) => c.spec.id === "kit-web");
		const api = model.components.find((c) => c.spec.id === "kit-api");
		expect(web?.status).toBe("major_outage");
		expect(api?.status).toBe("major_outage");
		expect(model.overall.indicator).toBe("critical");
		expect(model.activeIncidents).toHaveLength(1);
	});

	it("shows maintenance for operational components inside an active window", () => {
		const row = foldWith([
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.SloMeasured,
				{
					componentId: "dep-db",
					sloName: "availability",
					attainment: 1,
					target: 0.999,
					measuredAt: "2026-08-18T02:05:00.000Z",
				},
				{
					streamId: STREAM,
					seq: 1,
					ts: "2026-08-18T02:05:00.000Z",
					project: "shop",
				},
			),
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.MaintenanceScheduled,
				{
					maintenanceId: "MTN-1",
					title: "DB upgrade",
					windowStart: "2026-08-18T02:00:00.000Z",
					windowEnd: "2026-08-18T03:00:00.000Z",
					affectedComponents: ["dep-db"],
					expectedImpact: "Reads briefly delayed.",
				},
				{
					streamId: STREAM,
					seq: 2,
					ts: "2026-08-17T00:00:00.000Z",
					project: "shop",
				},
			),
		]);
		const model = toStatusPageModel(row, {
			scope: SCOPE,
			evaluatedAt: "2026-08-18T02:10:00.000Z",
		});
		expect(model.components[0]?.status).toBe("maintenance");
		expect(model.overall.indicator).toBe("maintenance");
	});

	it("moves resolved incidents to recent and drops them after the window", () => {
		const row = foldWith([
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.IncidentOpened,
				{
					incidentId: "INC-1",
					title: "Blip",
					impact: "minor",
					affectedComponents: [],
					currentStatus: "investigating",
				},
				{
					streamId: STREAM,
					seq: 1,
					ts: "2026-08-01T00:00:00.000Z",
					project: "shop",
				},
			),
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.IncidentResolved,
				{ incidentId: "INC-1", resolutionSummary: "Recovered." },
				{
					streamId: STREAM,
					seq: 2,
					ts: "2026-08-01T01:00:00.000Z",
					project: "shop",
				},
			),
		]);
		const recent = toStatusPageModel(row, {
			scope: SCOPE,
			evaluatedAt: "2026-08-10T00:00:00.000Z",
		});
		expect(recent.activeIncidents).toHaveLength(0);
		expect(recent.recentIncidents).toHaveLength(1);
		const later = toStatusPageModel(row, {
			scope: SCOPE,
			evaluatedAt: "2026-09-01T00:00:00.000Z",
		});
		expect(later.recentIncidents).toHaveLength(0);
	});

	it("orders incidents and maintenances by instant across ISO precisions and offsets", () => {
		const opened = (incidentId: string, seq: number, ts: string) =>
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.IncidentOpened,
				{
					incidentId,
					title: incidentId,
					impact: "minor",
					affectedComponents: [],
					currentStatus: "investigating",
				},
				{ streamId: STREAM, seq, ts, project: "shop" },
			);
		const resolved = (incidentId: string, seq: number, ts: string) =>
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.IncidentResolved,
				{ incidentId, resolutionSummary: "Recovered." },
				{ streamId: STREAM, seq, ts, project: "shop" },
			);
		const scheduled = (
			maintenanceId: string,
			seq: number,
			windowStart: string,
		) =>
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.MaintenanceScheduled,
				{
					maintenanceId,
					title: maintenanceId,
					windowStart,
					windowEnd: "2026-08-20T00:00:00.000Z",
					affectedComponents: [],
					expectedImpact: "None.",
				},
				{
					streamId: STREAM,
					seq,
					ts: "2026-08-01T00:00:00.000Z",
					project: "shop",
				},
			);
		const row = foldWith([
			opened("ACTIVE-LATER", 1, "2026-08-02T00:00:00.500Z"),
			opened("ACTIVE-EARLIER", 2, "2026-08-02T00:00:00Z"),
			opened("ACTIVE-OFFSET", 3, "2026-08-02T00:30:00+01:00"),
			opened("RECENT-LATER", 4, "2026-08-01T00:00:00Z"),
			opened("RECENT-EARLIER", 5, "2026-08-01T00:00:00Z"),
			resolved("RECENT-LATER", 6, "2026-08-03T00:00:00.500Z"),
			resolved("RECENT-EARLIER", 7, "2026-08-03T00:00:00Z"),
			scheduled("MTN-LATER", 8, "2026-08-19T00:00:00.500Z"),
			scheduled("MTN-EARLIER", 9, "2026-08-19T00:00:00Z"),
			scheduled("MTN-OFFSET", 10, "2026-08-19T00:30:00+01:00"),
		]);
		const model = toStatusPageModel(row, {
			scope: SCOPE,
			evaluatedAt: "2026-08-10T00:00:00.000Z",
		});
		expect(model.activeIncidents.map((incident) => incident.id)).toEqual([
			"ACTIVE-LATER",
			"ACTIVE-EARLIER",
			"ACTIVE-OFFSET",
		]);
		expect(model.recentIncidents.map((incident) => incident.id)).toEqual([
			"RECENT-LATER",
			"RECENT-EARLIER",
		]);
		expect(model.maintenances.map((maintenance) => maintenance.id)).toEqual([
			"MTN-OFFSET",
			"MTN-EARLIER",
			"MTN-LATER",
		]);
	});

	it("rejects recent-incident windows outside the nonnegative safe integer contract", () => {
		for (const recentIncidentWindowMs of [
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			Number.NaN,
			-1,
			0.5,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			expect(() =>
				toStatusPageModel(undefined, {
					scope: SCOPE,
					evaluatedAt: "2026-08-17T00:00:00.000Z",
					recentIncidentWindowMs,
				}),
			).toThrow(/recentIncidentWindowMs/);
		}
	});

	it("rejects a non-ISO evaluatedAt", () => {
		expect(() =>
			toStatusPageModel(undefined, { scope: SCOPE, evaluatedAt: "yesterday" }),
		).toThrow(TypeError);
	});

	it("returns frozen models", () => {
		const model = toStatusPageModel(undefined, {
			scope: SCOPE,
			evaluatedAt: "2026-08-17T00:00:00.000Z",
		});
		expect(Object.isFrozen(model)).toBe(true);
		expect(Object.isFrozen(model.components)).toBe(true);
	});
});

const TIMESTAMP = fc.constantFrom(
	"2026-08-17T00:00:00Z",
	"2026-08-17T00:00:00.000Z",
	"2026-08-17T00:00:00.5Z",
	"2026-08-17T01:00:00+01:00",
	"2026-08-17T00:30:00Z",
	"not a timestamp",
);

const INCIDENT_ID = fc.constantFrom("INC-1", "INC-2", "inc-1");

const INCIDENT = fc
	.tuple(
		INCIDENT_ID,
		TIMESTAMP,
		TIMESTAMP,
		fc.option(TIMESTAMP, { nil: undefined }),
	)
	.map(([id, openedAt, updatedAt, resolvedAt]): IncidentRecord => {
		const incident: IncidentRecord = {
			id,
			title: "Checkout down",
			state: resolvedAt === undefined ? "investigating" : "resolved",
			impact: "major",
			affectedComponents: ["kit-web"],
			openedAt,
			updatedAt,
			updates: [],
		};
		return resolvedAt === undefined ? incident : { ...incident, resolvedAt };
	});

describe("status page ordering", () => {
	it("orders active incidents newest opened first, a total order on openedAt and id", () => {
		assertTotalOrder(compareIncidentsByNewestOpened, INCIDENT, {
			equals: (left, right) =>
				left.openedAt === right.openedAt && left.id === right.id,
		});
	});

	it("orders recent incidents newest closed first, a total order on resolvedAt or updatedAt and id", () => {
		assertTotalOrder(compareIncidentsByNewestClosed, INCIDENT, {
			equals: (left, right) =>
				(left.resolvedAt ?? left.updatedAt) ===
					(right.resolvedAt ?? right.updatedAt) && left.id === right.id,
		});
	});

	it("orders maintenances by window start, a total order on windowStart and id", () => {
		const maintenance = fc
			.tuple(fc.constantFrom("MW-1", "MW-2"), TIMESTAMP)
			.map(
				([id, windowStart]): MaintenanceRecord => ({
					id,
					title: "Database upgrade",
					state: "scheduled",
					windowStart,
					windowEnd: "2026-08-18T00:00:00Z",
					affectedComponents: ["kit-api"],
					expectedImpact: "none",
				}),
			);
		assertTotalOrder(compareMaintenancesByWindowStart, maintenance, {
			equals: (left, right) =>
				left.windowStart === right.windowStart && left.id === right.id,
		});
	});

	it("lists active incidents by the instant they opened, not by their text", () => {
		const opened = (incidentId: string, seq: number, ts: string) =>
			statusEnvelope(
				STATUS_SIGNAL_EVENTS.IncidentOpened,
				{
					incidentId,
					title: incidentId,
					impact: "minor",
					affectedComponents: ["kit-web"],
					currentStatus: "investigating",
				},
				{ streamId: STREAM, seq, ts, project: "shop" },
			);
		const row = foldWith([
			opened("INC-OFFSET", 1, "2026-08-17T01:00:00+02:00"),
			opened("INC-UTC", 2, "2026-08-16T23:30:00Z"),
			opened("INC-FRACTION", 3, "2026-08-16T23:30:00.5Z"),
		]);
		const model = toStatusPageModel(row, {
			scope: SCOPE,
			evaluatedAt: "2026-08-17T00:00:00Z",
		});
		expect(model.activeIncidents.map((incident) => incident.id)).toEqual([
			"INC-FRACTION",
			"INC-UTC",
			"INC-OFFSET",
		]);
	});
});
