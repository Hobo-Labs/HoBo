import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryEventStore } from "@hobo/fleet-core/testing";
import {
	createStatusPageProjection,
	STATUS_SIGNAL_EVENTS,
} from "@hobo/observability-status-page";
import { MessageProviderPact, Pact } from "@pact-foundation/pact";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createStatusFeed } from "../../src/status/index.js";

const provider = "FleetAuthorityStatusFeed";
const START = Date.parse("2026-11-01T10:00:10.000Z");
const measured = (attainment: number) => ({
	type: "slo.Measured",
	data: {
		componentId: "fleet-enrollment-api",
		componentLabel: "Fleet enrollment API",
		sloName: "availability",
		attainment,
		target: 0.999,
		measuredAt: "2026-11-01T10:01:00.000Z",
		scopeKey: "service:hobo-fleet-authority",
	},
});
const minutes = [
	{
		minute: "a minute in which every request was answered",
		answers: [true, true],
		event: measured(1),
		status: "operational",
	},
	{
		minute: "a minute without a request",
		answers: [],
		event: measured(1),
		status: "operational",
	},
	{
		minute: "a minute in which half of the requests failed",
		answers: [true, false],
		event: measured(0.5),
		status: "major_outage",
	},
];

async function published(answers: readonly boolean[]) {
	const store = createMemoryEventStore();
	let now = START;
	const feed = createStatusFeed({ store, now: () => now, log: () => {} });
	for (const up of answers) feed.record("enrollment-api", up);
	now += 60_000;
	await feed.tick();
	for await (const event of store.read("slo-fleet-enrollment-api"))
		return event;
	throw new Error("the feed published nothing");
}

const received = new Map<string, unknown>();
let dir = "";
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "status-feed-pact-"));
	for (const row of minutes) {
		await new Pact({
			consumer: "StatusPage",
			provider,
			dir,
			logLevel: "error",
		})
			.addAsynchronousInteraction()
			.expectsToReceive(row.minute, (builder) =>
				builder.withJSONContent(row.event),
			)
			.executeTest(async ({ contents }) => {
				received.set(row.minute, contents.content);
			});
	}
});
afterAll(() => rm(dir, { recursive: true, force: true }));

it.each(minutes)("the status page shows $minute as $status", async (row) => {
	const envelope = await published([]);
	const { type, data } = JSON.parse(JSON.stringify(received.get(row.minute)));
	expect(type).toBe(STATUS_SIGNAL_EVENTS.SloMeasured);
	const page = createStatusPageProjection();
	const [scope] = page.query(page.fold([{ ...envelope, type, data }]));
	expect(scope?.scopeKey).toBe(row.event.data.scopeKey);
	expect(scope?.components[data.componentId]).toMatchObject({
		label: data.componentLabel,
		status: row.status,
	});
});

it("the authority's feed publishes those events", async () => {
	const files = await readdir(dir);
	expect(files).toHaveLength(1);
	const verified: string[] = [];
	await new MessageProviderPact({
		provider,
		logLevel: "error",
		pactUrls: files.map((file) => join(dir, file)),
		messageProviders: Object.fromEntries(
			minutes.map(({ minute, answers }) => [
				minute,
				async () => {
					const { type, data } = await published(answers);
					verified.push(minute);
					return { type, data };
				},
			]),
		),
	}).verify();
	expect(verified.sort()).toEqual(minutes.map((row) => row.minute).sort());
});
