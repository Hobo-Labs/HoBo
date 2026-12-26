import {
	createEventEnvelope,
	type DurableEventStore,
	EVENTSTORE_LIMITS,
	journalPage,
	type PositionedEvent,
	parseEventPosition,
	type ReadAllOptions,
} from "@hobo/core";
import { expect, it } from "vitest";
import { provesPagedReadAll } from "../src/suites/eventstore.js";

type Read = (
	log: readonly PositionedEvent[],
	page: ReadAllOptions & { readonly limit: number },
) => AsyncIterable<PositionedEvent>;

function storeReading(read: Read) {
	return () => {
		const log: PositionedEvent[] = [];
		const append: DurableEventStore["append"] = async (
			streamId,
			events,
			{ expectedSeq, tenant, actor },
		) => {
			const appended = events.map((event, index) =>
				createEventEnvelope({
					...event,
					id: `event-${log.length + index + 1}`,
					streamId,
					seq: expectedSeq + index + 1,
					ts: "2026-12-01T00:00:00.000Z",
					tenant,
					actor,
				}),
			);
			for (const event of appended)
				log.push({ position: parseEventPosition(log.length + 1), event });
			return { streamId, appended, deduped: [] };
		};
		return {
			append,
			readAll: (page?: ReadAllOptions) =>
				read(log, {
					...page,
					limit: page?.limit ?? EVENTSTORE_LIMITS.maxReadPage,
				}),
			close() {},
		};
	};
}

const BROKEN = {
	"shortens a page that is over the limit without refusing it": (log, page) =>
		journalPage(log, {
			...page,
			limit: Math.min(page.limit, EVENTSTORE_LIMITS.maxReadPage),
		}),
	"applies the filter after cutting the page": async function* (
		log,
		{ filter, ...page },
	) {
		for await (const item of journalPage(log, page))
			if ((filter?.type ?? item.event.type) === item.event.type) yield item;
	},
	"ignores the tenant": (log, { tenant: _tenant, ...page }) =>
		journalPage(log, page),
	"returns short pages": (log, page) =>
		journalPage(log, {
			...page,
			limit: page.limit === EVENTSTORE_LIMITS.maxReadPage ? 500 : page.limit,
		}),
} satisfies Record<string, Read>;

it("passes a store that pages, filters and refuses like the port", async () => {
	expect(await provesPagedReadAll(storeReading(journalPage))).toBe(true);
});

it.each(Object.entries(BROKEN))("fails a store that %s", async (_, read) => {
	expect(await provesPagedReadAll(storeReading(read))).toBe(false);
});

it("stops at a store that ignores the position", async () => {
	const stuck: Read = (log, { after: _after, ...page }) =>
		journalPage(log, page);
	await expect(provesPagedReadAll(storeReading(stuck))).rejects.toThrow(
		"position after",
	);
});
