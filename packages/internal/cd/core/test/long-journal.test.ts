import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, type JsonValue, toJson } from "@bufbuild/protobuf";
import { EVENTSTORE_LIMITS } from "@hobo/core";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	BuildOrigin,
	CampSetRecordSchema,
	DeltaRecordSchema,
	PromotionRecordSchema,
	RetentionPolicyRecordSchema,
	TrustedPublisherRecordSchema,
} from "../src/_generated/cd_pb.js";
import { createBuildLedger } from "../src/builds/index.js";
import {
	createJournalRailCatalog,
	createJournalRailEventReader,
	RAIL_EVENT_TYPES,
} from "../src/compose/rails.js";
import {
	createEscalations,
	ESCALATION_EVENTS,
} from "../src/escalation/index.js";
import {
	CD_DEFAULTS,
	CD_EVENTS,
	CD_STREAMS,
	DELTA_SCHEMA,
} from "../src/events.js";
import { eventsOf, streamsWith } from "../src/fanout/journal.js";
import { readTrustedPublishers } from "../src/ingest/publishers.js";
import { createCampInventory } from "../src/inventory/index.js";
import { createDesiredState } from "../src/sets/index.js";
import { artifact, manifest } from "./builds/builders.js";
import {
	clock,
	context,
	DAY,
	digestOf,
	FakeAuthorizer,
	MapArtifactVerifier,
	OPERATOR,
	RecordingTelemetry,
	TENANT,
} from "./builds/fakes.js";
import {
	contextOf,
	fakeReceiver,
	fakeRotation,
	INCIDENT,
	MINUTE,
	POLICY,
} from "./escalation/fakes.js";
import { githubPublisher } from "./ingest/oidc.js";
import { FakeDesired, FakeRails, FakeTopology } from "./inventory/fakes.js";
import { createFakeArtifactStore, deltaId } from "./sets/fakes.js";

const PAGE = EVENTSTORE_LIMITS.maxReadPage;

describe("readers of a journal longer than one page", () => {
	let store: SqliteJournal;
	let dir: string;
	let time: ReturnType<typeof clock>;
	beforeEach(() => {
		time = clock();
		dir = mkdtempSync(join(tmpdir(), "cd-long-journal-"));
		const path = join(dir, "journal.sqlite");
		store = new SqliteJournal(createNodeSqliteDriver({ path }), {
			clock: { now: () => new Date(time.now()).toISOString() },
		});
	});
	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const append = (streamId: string, type: string, data: JsonValue, seq = 0) =>
		store.append(streamId, [{ type, data }], {
			expectedSeq: seq,
			actor: OPERATOR,
			tenant: TENANT,
		});
	async function fill(
		streamId: (index: number) => string,
		type: string,
		data: (index: number) => JsonValue,
	) {
		for (let index = 0; index < PAGE; index++)
			await append(streamId(index), type, data(index));
	}
	async function unrelated() {
		const batch = EVENTSTORE_LIMITS.maxBatchEvents;
		for (let seq = 0; seq < PAGE; seq += batch)
			await store.append(
				"host-status",
				Array.from({ length: batch }, () => ({
					type: "deployment.StatusObserved",
					data: {},
				})),
				{ expectedSeq: seq, actor: OPERATOR, tenant: TENANT },
			);
	}
	const base = () => ({ store, tenant: TENANT, now: time.now });

	it("keeps a build whose promotion was requested after a page of finished ones", async () => {
		const artifacts = new MapArtifactVerifier();
		const item = artifact("api", "api-1");
		artifacts.register(item.coordinate, item.digest);
		const ledger = createBuildLedger({
			...base(),
			artifacts,
			telemetry: new RecordingTelemetry(),
			authorizer: new FakeAuthorizer(),
		});
		const recorded = await ledger.record(
			{
				manifest: manifest({ artifacts: [item], provenance: [] }),
				origin: BuildOrigin.MANIFEST,
			},
			context(time.now),
		);
		if (!recorded.ok) throw new Error(JSON.stringify(recorded.reasons));
		const { buildId } = recorded.value;
		const request = (promotionId: string, build: string) =>
			toJson(
				PromotionRecordSchema,
				create(PromotionRecordSchema, { promotionId, buildId: build }),
			);
		const stream = (index: number) => CD_STREAMS.promotion(`old-${index}`);
		for (let index = 0; index < PAGE; index++) {
			const data = request(`old-${index}`, digestOf("old"));
			await append(stream(index), CD_EVENTS.EnvPromoteRequested, data);
			await append(stream(index), CD_EVENTS.EnvPromoted, data, 1);
		}
		await append(
			CD_STREAMS.promotion("current"),
			CD_EVENTS.EnvPromoteRequested,
			request("current", buildId),
		);
		time.advance(CD_DEFAULTS.retentionKeepUnpromotedMs + DAY);
		const policy = create(RetentionPolicyRecordSchema, {
			bindle: "shop",
			keepPerCamp: 1,
			keepUnpromotedMs: BigInt(CD_DEFAULTS.retentionKeepUnpromotedMs),
		});
		expect(await ledger.retire(policy, context(time.now))).toEqual([]);
	});

	it("reports a Rail activated after a page of other events", async () => {
		await unrelated();
		const rail = {
			id: "rail-1",
			stationId: "st1",
			contentHash: digestOf("rail"),
		};
		await append("station-st1", RAIL_EVENT_TYPES.approved, { rail });
		await append(
			"station-st1",
			RAIL_EVENT_TYPES.activated,
			{ contentHash: rail.contentHash },
			1,
		);
		const catalog = createJournalRailCatalog({ store });
		expect((await catalog.active("st1"))?.railDigest).toBe(rail.contentHash);
		const statuses: string[] = [];
		const read = createJournalRailEventReader({ store });
		for await (const event of read(undefined, new AbortController().signal))
			statuses.push(event.status);
		expect(statuses).toEqual(["approved", "active"]);
	});

	it("lists every Camp set", async () => {
		await fill(
			(index) => CD_STREAMS.campSet(`set-${index}`),
			CD_EVENTS.CampSetDefined,
			(index) =>
				toJson(
					CampSetRecordSchema,
					create(CampSetRecordSchema, { name: `set-${index}` }),
				),
		);
		await append(
			CD_STREAMS.campSet("latest"),
			CD_EVENTS.CampSetDefined,
			toJson(
				CampSetRecordSchema,
				create(CampSetRecordSchema, { name: "latest" }),
			),
		);
		const inventory = createCampInventory({
			...base(),
			topology: new FakeTopology([]),
			rails: new FakeRails(),
			desired: new FakeDesired(),
			authorizer: new FakeAuthorizer(),
			telemetry: new RecordingTelemetry(),
		});
		expect(await inventory.sets()).toHaveLength(PAGE + 1);
	});

	it("finds the Camp of a Delta opened after a page of others", async () => {
		const opened = (id: string, campId: string) =>
			toJson(
				DeltaRecordSchema,
				create(DeltaRecordSchema, {
					schemaVersion: DELTA_SCHEMA,
					deltaId: id,
					campId,
					intent: "promote",
					buildId: digestOf("web"),
				}),
			);
		await fill(
			(index) => CD_STREAMS.campSpec(`camp-${index}`),
			CD_EVENTS.DeltaOpened,
			(index) => opened(`old-${index}`, `camp-${index}`),
		);
		await append(
			CD_STREAMS.campSpec("prod"),
			CD_EVENTS.DeltaOpened,
			opened("current", "prod"),
		);
		const desired = createDesiredState({
			...base(),
			artifacts: createFakeArtifactStore(),
		});
		expect((await desired.get(deltaId("current")))?.campId).toBe("prod");
	});

	it("uses the latest trust record for a publisher", async () => {
		const trust = (issuer: string) =>
			toJson(TrustedPublisherRecordSchema, githubPublisher({ issuer }));
		await fill(
			(index) => `cd-publisher-history-${index}`,
			CD_EVENTS.PublisherTrusted,
			() => trust("https://old.example"),
		);
		await append(
			"cd-publisher-latest",
			CD_EVENTS.PublisherTrusted,
			trust("https://new.example"),
		);
		const publishers = await readTrustedPublishers(base());
		expect([...publishers.values()].map((record) => record.issuer)).toEqual([
			"https://new.example",
		]);
	});

	it("lists every fan-out stream and event", async () => {
		await fill(
			(index) => CD_STREAMS.fanout(`old-${index}`),
			CD_EVENTS.FanoutStarted,
			() => ({}),
		);
		await append(CD_STREAMS.fanout("current"), CD_EVENTS.FanoutStarted, {});
		const streams = await streamsWith(store, CD_EVENTS.FanoutStarted, TENANT);
		expect(streams.at(-1)).toBe(CD_STREAMS.fanout("current"));
		expect(await eventsOf(store, CD_EVENTS.FanoutStarted, TENANT)).toHaveLength(
			PAGE + 1,
		);
	});

	it("escalates an incident opened after a page of others on the first tick of a new host", async () => {
		for (let index = 0; index < PAGE; index++)
			await store.append(
				`other-escalation-${index}`,
				[{ type: ESCALATION_EVENTS.opened, data: {} }],
				{ expectedSeq: 0, actor: OPERATOR, tenant: "other" },
			);
		const receiver = fakeReceiver(time);
		const host = () =>
			createEscalations({
				store,
				rotation: fakeRotation("ada", "grace"),
				receiver,
			});
		const ctx = contextOf(time);
		await host().open(INCIDENT, POLICY, ctx);
		time.advance(5 * MINUTE);

		await host().tick(ctx);

		expect(receiver.requests.map((page) => page.responderId)).toEqual([
			"ada",
			"grace",
		]);
	});
});
