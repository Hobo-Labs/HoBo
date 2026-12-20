import { compareInstants, parseInstant } from "@hobo/core/order";
import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import {
	compareFailoversNewestFirst,
	compareTimelineEntries,
	type TimelineEntry,
} from "../../src/service/views.js";

const instantText = fc.constantFrom(
	"2026-11-12T00:00:00Z",
	"2026-11-12T00:00:00.000Z",
	"2026-11-12T00:00:00.25Z",
	"2026-11-12T00:00:00.5Z",
	"2026-11-12T01:00:00+01:00",
	"2026-11-12T00:30:00.000Z",
);

const sameInstant = (left: string, right: string) =>
	compareInstants(parseInstant(left), parseInstant(right)) === 0;

const timelineEntry = fc.record({
	at: instantText,
	kind: fc.constantFrom(
		"recorded",
		"promotion",
		"qualified",
		"approved",
		"yanked",
		"retired",
	),
	campId: fc.constantFrom(undefined, "camp-a", "camp-b"),
	detail: fc.constantFrom({}, { by: "someone" }),
}) satisfies fc.Arbitrary<TimelineEntry>;

const failover = fc.record({
	updatedAt: instantText,
	failoverId: fc.constantFrom("fo-1", "fo-2", "fo-10"),
});

describe("Freight timeline order", () => {
	it("is a total order on the instant, kind and Camp key", () => {
		assertTotalOrder(compareTimelineEntries, timelineEntry, {
			equals: (left, right) =>
				sameInstant(left.at, right.at) &&
				left.kind === right.kind &&
				left.campId === right.campId,
		});
	});

	it("orders entries by instant, not by text", () => {
		const whole: TimelineEntry = {
			at: "2026-11-12T00:00:00Z",
			kind: "approved",
			campId: undefined,
			detail: {},
		};
		const half: TimelineEntry = {
			at: "2026-11-12T00:00:00.500Z",
			kind: "recorded",
			campId: undefined,
			detail: {},
		};
		expect([half, whole].sort(compareTimelineEntries)).toEqual([whole, half]);
	});
});

describe("failover list order", () => {
	it("is a total order on the update instant and failover id key", () => {
		assertTotalOrder(compareFailoversNewestFirst, failover, {
			equals: (left, right) =>
				sameInstant(left.updatedAt, right.updatedAt) &&
				left.failoverId === right.failoverId,
		});
	});

	it("lists the most recently updated failover first across offsets", () => {
		const later = { updatedAt: "2026-11-12T00:30:00.000Z", failoverId: "fo-1" };
		const earlier = {
			updatedAt: "2026-11-12T01:00:00+01:00",
			failoverId: "fo-2",
		};
		expect([earlier, later].sort(compareFailoversNewestFirst)).toEqual([
			later,
			earlier,
		]);
	});
});
