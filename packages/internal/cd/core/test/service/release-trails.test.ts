import { create, toJson } from "@bufbuild/protobuf";
import type { JsonObject } from "@hobo/core";
import { expect, it } from "vitest";
import { SetOrigin, SetRecordSchema } from "../../src/_generated/cd_pb.js";
import { sha256Digest } from "../../src/artifacts/digest.js";
import { isJsonObject } from "../../src/authz/json.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import { DRIVER_ONLY_PREFIX, promotionIdFor } from "../../src/promotion/ids.js";
import { recordYardObservation } from "../../src/service/index.js";
import { get, json, text } from "./harness.js";
import { releaseWorld } from "./release-world.js";

it("replays only scoped Yard decisions, authority and failures and streams no raw receipts", async () => {
	const { api, deploy, accessState, ctx, store } = releaseWorld();
	const ids = await deploy(false, "yard");
	const promotionId = promotionIdFor(ctx.tenant, ids.planId);
	const buildId = sha256Digest(Buffer.from("build"));
	const request = {
		promotionId,
		buildId,
		targetCampIds: ["eu"],
		idempotencyKey: DRIVER_ONLY_PREFIX + ids.planId,
		requestedBy: "private-requester",
	};
	const append = (type: string, expectedSeq: number) =>
		store.append(
			CD_STREAMS.promotion(promotionId),
			[
				{
					type,
					data: {
						...request,
						reasons: [{ code: "data-unavailable", message: "private-message" }],
					},
				},
			],
			{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq },
		);
	const held = {
		promotionId,
		buildId,
		camp: "eu",
		migration: sha256Digest(Buffer.from("migration")),
		state: "data.held",
		authority: "source",
		generation: 1,
	} as const;
	await append(CD_EVENTS.EnvPromoteRequested, 0);
	await recordYardObservation(store, ctx, {
		...held,
		promotionId: "private-foreign",
	});
	await recordYardObservation(store, ctx, held);
	await recordYardObservation(store, ctx, held);
	await recordYardObservation(store, ctx, {
		...held,
		state: "data.transferred",
		authority: "target",
		generation: 2,
	});
	await append(CD_EVENTS.EnvPromoteRejected, 1);
	await store.append(
		"cd-yard-observation:forged",
		[{ type: "cd.YardAuthorityObserved", data: { ...held, generation: 3 } }],
		{ tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
	);
	const read = (path: string) =>
		api.handle(get("/v1/cd/" + path), new AbortController().signal);
	for (const path of [
		`releases/${ids.releaseId}`,
		`plans/${ids.planId}`,
		`operations/${ids.operationId}`,
	]) {
		const body = await json(await read(path));
		expect(body.value.trails).toMatchObject([
			{
				type: "promotion.requested",
				planId: ids.planId,
				targetId: ids.targetId,
				station: "team-a",
				junction: "front",
			},
			{ type: "data.held", generation: 1, authority: "source" },
			{ type: "data.transferred", generation: 2, authority: "target" },
			{ type: "promotion.failed", reason: "data-unavailable" },
		]);
		expect(JSON.stringify(body)).not.toContain("private-");
	}
	const scoped = await text(await read("stream?scope=releases"));
	expect(scoped).toContain("event: cd.YardAuthorityObserved");
	expect(scoped).not.toMatch(
		/private-|cd-yard-observation|idempotencyKey|migration/u,
	);
	expect(await text(await read("stream"))).not.toContain(
		"cd.YardAuthorityObserved",
	);
	accessState.apps = ["not-shop"];
	expect(await text(await read("stream?scope=releases"))).not.toContain(
		"cd.YardAuthorityObserved",
	);
	expect((await read(`releases/${ids.releaseId}`)).status).toBe(404);
});

it("keeps the decision behind a promotion when the host keeps reporting the same state", async () => {
	const { api, deploy, ctx, store } = releaseWorld();
	const ids = await deploy(false, "yard");
	const { tenant, principal: actor } = ctx;
	const promotionId = promotionIdFor(tenant, ids.planId);
	const buildId = sha256Digest(Buffer.from("build"));
	const promotion = CD_STREAMS.promotion(promotionId);
	const setId = "set_12345678";
	const digest = sha256Digest(Buffer.from("plan"));
	const seqs = new Map<string, number>();
	const append = async (streamId: string, type: string, data: JsonObject) => {
		const expectedSeq = seqs.get(streamId) ?? 0;
		await store.append(streamId, [{ type, data }], {
			tenant,
			actor,
			expectedSeq,
		});
		seqs.set(streamId, expectedSeq + 1);
	};
	const step = (name: string, emittedType: string) =>
		append(promotion, "saga.StepEmitted", {
			sagaId: `cd.promotion:${promotionId}`,
			step: `eu|${name}`,
			emittedType,
		});
	await append(promotion, CD_EVENTS.EnvPromoteRequested, {
		promotionId,
		buildId,
		targetCampIds: ["eu"],
		idempotencyKey: DRIVER_ONLY_PREFIX + ids.planId,
		requestedBy: "owner",
	});
	await step("gated", "allow gate_1");
	const set = toJson(
		SetRecordSchema,
		create(SetRecordSchema, {
			schemaVersion: "hobo.cd.set/v1",
			setId,
			tenant,
			campId: "eu",
			buildId,
			planHash: digest,
			contentHash: digest,
			resolvedSetDigest: digest,
			resolvedSetBytes: 1n,
			origin: SetOrigin.PROMOTION,
			gateDecisionId: "gate_1",
			createdAt: new Date(ctx.now()).toISOString(),
		}),
	);
	if (!isJsonObject(set)) throw new Error("Invalid Set");
	await append(CD_STREAMS.campSpec("eu"), CD_EVENTS.SetCreated, set);
	await step("applied", setId);
	const report = (type: string, code?: string) =>
		append(CD_STREAMS.campStatus("eu"), type, {
			observation: {
				campId: "eu",
				setId,
				...(code && { reasons: [{ code }] }),
			},
		});
	for (let i = 0; i < 250; i++) await report(CD_EVENTS.Converged);
	await report(CD_EVENTS.ReconcileBlocked, "lease-held");
	await report(CD_EVENTS.ReconcileBlocked, "lease-held");
	await report(CD_EVENTS.Converged);
	const { value } = await json(
		await api.handle(
			get(`/v1/cd/plans/${ids.planId}`),
			new AbortController().signal,
		),
	);
	expect(
		value.trails.map((item: { type: string; reason?: string }) => [
			item.type,
			item.reason,
		]),
	).toEqual([
		["promotion.requested", undefined],
		["gate.decided", "allow"],
		[CD_EVENTS.Converged, undefined],
		[CD_EVENTS.ReconcileBlocked, "lease-held"],
		[CD_EVENTS.Converged, undefined],
	]);
	const streamed = await text(
		await api.handle(
			get("/v1/cd/stream?scope=releases"),
			new AbortController().signal,
		),
	);
	expect(streamed.match(/event: deployment\.Converged/gu)).toHaveLength(2);
});
