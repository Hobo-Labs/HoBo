import { describe, expect, it } from "vitest";
import {
	createEventEnvelope,
	EVENTSTORE_LIMITS,
	journalPage,
	type PositionedEvent,
	parseEventPosition,
	parsePageLimit,
	type ReadAllOptions,
	readJournal,
} from "../src/index.js";

const PAGE = EVENTSTORE_LIMITS.maxReadPage;

const LOG = Array.from({ length: 2 * PAGE + 2 }, (_, index) => ({
	position: parseEventPosition(index + 1),
	event: createEventEnvelope({
		id: `event-${index}`,
		type: index % 2 ? "test.Odd" : "test.Even",
		streamId: index < PAGE ? "early" : "late",
		seq: index < PAGE ? index + 1 : index - PAGE + 1,
		ts: "2026-12-01T00:00:00.000Z",
		tenant: index % 4 < 2 ? "acme" : "other",
		lane: index % 3 ? "blue" : "green",
		actor: { kind: "service", id: "test" },
		data: {},
	}),
}));

function pagedStore(log: readonly PositionedEvent[]) {
	const pages: (number | undefined)[] = [];
	return {
		pages,
		readAll(options: ReadAllOptions = {}) {
			pages.push(options.limit);
			return journalPage(log, { ...options, limit: options.limit ?? PAGE });
		},
	};
}

async function positions(items: AsyncIterable<PositionedEvent>) {
	const out: bigint[] = [];
	for await (const { position } of items) out.push(position);
	return out;
}

const expected = (keep: (item: (typeof LOG)[number]) => boolean) =>
	LOG.filter(keep).map(({ position }) => position);

describe("readJournal", () => {
	it("reads to the end where one page stops short", async () => {
		const store = pagedStore(LOG);
		expect(await positions(store.readAll())).toHaveLength(PAGE);
		expect(await positions(readJournal(store))).toEqual(expected(() => true));
		expect(store.pages).toEqual([undefined, PAGE, PAGE, PAGE]);
	});

	it.each([
		["type", { filter: { type: "test.Odd" } }, "test.Odd"],
		["stream", { filter: { streamId: "late" } }, "late"],
		["tenant", { tenant: "acme" }, "acme"],
		["lane", { lane: "blue" }, "blue"],
	] as const)(
		"keeps the %s filter and the start on every page",
		async (_, query, value) => {
			const after = parseEventPosition(3);
			expect(
				await positions(readJournal(pagedStore(LOG), { ...query, after })),
			).toEqual(
				expected(
					({ position, event }) =>
						position > after &&
						[event.type, event.streamId, event.tenant, event.lane].includes(
							value,
						),
				),
			);
		},
	);

	it("asks for one more page only after a full one", async () => {
		const store = pagedStore(LOG.slice(0, PAGE));
		expect(await positions(readJournal(store))).toHaveLength(PAGE);
		expect(store.pages).toEqual([PAGE, PAGE]);
	});

	it("refuses a store that ignores the position it was given", async () => {
		const stuck = { readAll: () => journalPage(LOG, { limit: PAGE }) };
		await expect(positions(readJournal(stuck))).rejects.toThrow(
			`position after ${PAGE}`,
		);
	});
});

it.each([0, -1, 1.5, Number.NaN, PAGE + 1, Number.POSITIVE_INFINITY])(
	"refuses a page of %s events",
	async (limit) => {
		expect(() => parsePageLimit(limit)).toThrow(`integer from 1 to ${PAGE}`);
		await expect(positions(journalPage(LOG, { limit }))).rejects.toThrow(
			"limit",
		);
	},
);

it("reads one event or a full page", async () => {
	expect(await positions(journalPage(LOG, { limit: 1 }))).toEqual([1n]);
	expect(await positions(journalPage(LOG, { limit: PAGE }))).toHaveLength(PAGE);
});
