import { create, toJson } from "@bufbuild/protobuf";
import {
	type PipelineNodeRecord,
	PipelineNodeRecordSchema,
	type PipelineRecord,
	PipelineRecordSchema,
	PromotionRecordSchema,
	PromotionState,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import { createPipelineController } from "../../src/pipelines/index.js";
import type { ChangeWindows } from "../../src/ports.js";
import {
	FakeBuildLedger,
	FakeFanout,
	FakePlacement,
	FakePromotions,
	FakeTopology,
	ledgerPort,
} from "./doubles.js";
import {
	clock,
	context,
	MemoryEventStore,
	RecordingAuthorizer,
	RecordingTelemetry,
	T0,
	TENANT,
} from "./fakes.js";

type NodeInit = Parameters<typeof create<typeof PipelineNodeRecordSchema>>[1];
type PipelineInit = Parameters<typeof create<typeof PipelineRecordSchema>>[1];

export function node(name: string, fields: NodeInit = {}): PipelineNodeRecord {
	const record = create(PipelineNodeRecordSchema, fields);
	record.name = name;
	return record;
}

export function pipeline(
	name: string,
	nodes: readonly PipelineNodeRecord[],
	fields: PipelineInit = {},
): PipelineRecord {
	const record = create(PipelineRecordSchema, fields);
	record.name = name;
	record.nodes = [...nodes];
	if (record.bindle === "") record.bindle = "acme/shop";
	return record;
}

export type HarnessOptions = Readonly<{
	windows?: ChangeWindows;
	placementContext?: boolean;
	start?: number;
}>;

export function harness(options: HarnessOptions = {}) {
	const c = clock(options.start ?? T0);
	const store = new MemoryEventStore(c.now);
	const ledger = new FakeBuildLedger();
	const promotions = new FakePromotions(store);
	const placement = new FakePlacement();
	const fanout = new FakeFanout();
	const topology = new FakeTopology();
	const authorizer = new RecordingAuthorizer();
	const telemetry = new RecordingTelemetry();
	for (const id of [
		"dev-1",
		"staging-1",
		"staging-2",
		"prod-1",
		"prod-2",
		"preview-1",
	])
		topology.add(id);
	const build = () =>
		createPipelineController({
			store,
			tenant: TENANT,
			now: c.now,
			build: ledgerPort(ledger),
			promotions,
			placement,
			fanout,
			topology,
			authorizer,
			telemetry,
			windows: options.windows,
			placementContext:
				options.placementContext === false
					? undefined
					: async () => ({
							stationId: "station-1",
							subject: { classifications: [], residency: [] },
						}),
		});
	const controller = build();
	const ctx = context(c.now);
	return {
		c,
		store,
		ledger,
		promotions,
		placement,
		fanout,
		topology,
		authorizer,
		telemetry,
		controller,
		build,
		ctx,
		async source(name: string) {
			await store.seed(CD_STREAMS.source(name), CD_EVENTS.SourceDefined, {
				name,
				bindle: "acme/shop",
			});
		},
		async promoted(
			buildId: string,
			campIds: readonly string[],
			pipelineName: string,
			nodeName: string,
			state = PromotionState.PROMOTED,
		) {
			const prior = [...promotions.records.values()].findLast(
				(record) =>
					record.buildId === buildId &&
					record.pipeline === pipelineName &&
					record.node === nodeName,
			);
			const id = prior?.promotionId ?? `p-${store.all.length}`;
			await store.seed(
				CD_STREAMS.promotion(id),
				state === PromotionState.PROMOTED
					? CD_EVENTS.EnvPromoted
					: CD_EVENTS.EnvPromoteRejected,
				toJson(
					PromotionRecordSchema,
					create(PromotionRecordSchema, {
						promotionId: id,
						buildId,
						targetCampIds: [...campIds],
						pipeline: pipelineName,
						node: nodeName,
						state,
					}),
				),
			);
		},
	};
}
