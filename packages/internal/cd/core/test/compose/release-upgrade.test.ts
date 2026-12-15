import { readFileSync } from "node:fs";
import { fromJson, type JsonObject, toJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { FreightRecordSchema } from "../../src/_generated/cd_pb.js";
import {
	projectReleaseUpgrade,
	selectReleaseReader,
	type UpgradeCheckpoint,
} from "../../src/compose/release-upgrade.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import { freightIdentity } from "../../src/freight/manifest.js";
import {
	digestOf,
	MemoryEventStore,
	OPERATOR,
	TENANT,
} from "../freight/fakes.js";
import { CORPUS, ID } from "../freight/golden-events.js";

const golden: {
	campId: string;
	events: { type: string; data: JsonObject }[];
	expected: { currentSetId: string };
} = JSON.parse(
	readFileSync(
		new URL("../sets/fixtures/golden-journal.json", import.meta.url),
		"utf8",
	),
);
const opts = { tenant: TENANT, actor: OPERATOR, expectedSeq: 0 };
async function fixture() {
	const store = new MemoryEventStore();
	await store.append(CD_STREAMS.freight(ID), [...CORPUS], opts);
	await store.append(CD_STREAMS.campSpec(golden.campId), golden.events, opts);
	return store;
}
it("preserves the original Freight, hold evidence and current set across every checkpoint boundary", async () => {
	const store = await fixture();
	await store.append(
		CD_STREAMS.promotion("manual"),
		[
			{
				type: CD_EVENTS.EnvPromoteRequested,
				meta: { promotionAction: "pin", promotionSlot: "web" },
				data: { promotionId: "manual" },
			},
		],
		opts,
	);
	const input = { store, tenant: TENANT };
	const writes = store.appendCalls;
	const result = await projectReleaseUpgrade(input);
	if (!result.ok) throw new Error(JSON.stringify(result.reasons));
	const projection = result.value;
	expect(projection.freight).toEqual([
		expect.objectContaining({
			id: ID,
			alias: "juicy-geyser",
			status: "legacy-unbound",
			yanked: true,
			retired: true,
		}),
	]);
	expect(projection.camps).toContainEqual(
		expect.objectContaining({
			campId: golden.campId,
			setId: golden.expected.currentSetId,
		}),
	);
	expect(projection.holds).toMatchObject([{ action: "pin", slot: "web" }]);
	expect(await projectReleaseUpgrade(input)).toEqual(result);
	for (const crashAt of [1, CORPUS.length, CORPUS.length + 2]) {
		let saved: UpgradeCheckpoint | undefined;
		let step = 0;
		await expect(
			projectReleaseUpgrade({
				...input,
				checkpoint: async (state) => {
					if (++step === crashAt) throw new Error("power loss");
					saved = state;
				},
			}),
		).rejects.toThrow("power loss");
		expect(
			await projectReleaseUpgrade(saved ? { ...input, resume: saved } : input),
		).toEqual(result);
	}
	expect(store.appendCalls).toBe(writes);
	expect(selectReleaseReader(projection, { mode: "shadow" })).toMatchObject({
		ok: true,
		value: { read: "legacy", write: false },
	});
	expect(
		selectReleaseReader(projection, {
			mode: "active",
			expectedDigest: projection.digest,
			writers: [{ version: 1, drained: false }],
		}),
	).toMatchObject({ ok: false });
	expect(selectReleaseReader(projection, { mode: "legacy" })).toMatchObject({
		ok: true,
		value: { read: "legacy", write: false },
	});
});
it("refuses unknown event versions and a checkpoint from a different tenant", async () => {
	const store = await fixture();
	const first = await projectReleaseUpgrade({ store, tenant: TENANT });
	if (!first.ok) throw new Error("projection failed");
	expect(
		await projectReleaseUpgrade({
			store,
			tenant: "other",
			resume: first.value,
		}),
	).toMatchObject({ ok: false });
	await store.append(
		CD_STREAMS.freight(ID),
		[{ type: CD_EVENTS.FreightYanked, v: 9, data: { freightId: ID } }],
		{ ...opts, expectedSeq: CORPUS.length },
	);
	expect(
		await projectReleaseUpgrade({ store, tenant: TENANT, resume: first.value }),
	).toMatchObject({ ok: false, reasons: [{ code: "INCOMPATIBLE" }] });
});
async function directProjection(changed: boolean) {
	const store = new MemoryEventStore();
	const [original] = CORPUS;
	if (!original) throw new Error("missing corpus");
	const record = fromJson(FreightRecordSchema, original.data);
	const manifest = record.manifest;
	if (!manifest) throw new Error("missing manifest");
	Object.assign(record, freightIdentity(manifest));
	if (changed) manifest.declarationHash = digestOf("other declaration");
	await store.append(
		CD_STREAMS.freight(record.freightId),
		[{ ...original, data: toJson(FreightRecordSchema, record) }],
		opts,
	);
	const input = { store, tenant: TENANT };
	const result = await projectReleaseUpgrade({
		...input,
		resolve: async (freight) => {
			const artifact = freight.manifest?.artifacts[0];
			if (!artifact) return;
			return {
				evidenceDigest: digestOf("verified"),
				release: JSON.stringify({
					app: "shop",
					version: "2.4.0",
					v: 1,
					members: [
						{
							key: "web",
							type: "static",
							os: "portable",
							arch: "universal",
							entry: "index.html",
							content: artifact.digest,
						},
					],
				}),
			};
		},
	});
	if (!result.ok) throw new Error("projection failed");
	return { store, result };
}
it("refuses activation when direct content keeps its bytes but loses its declaration binding", async () => {
	const { store, result } = await directProjection(true);
	expect(result.value.freight[0]?.status).toBe("legacy-unbound");
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: result.value.digest,
			writers: [{ version: 2, drained: false }],
		}),
	).toMatchObject({ ok: false, reasons: [{ code: "INCOMPATIBLE" }] });
	expect(store.appendCalls).toBe(1);
});

it("binds only verified historical content and requires a current reviewed digest plus a drained writer fleet", async () => {
	const { store, result } = await directProjection(false);
	expect(result.value.freight[0]?.status).toBe("bound");
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: digestOf("stale"),
			writers: [{ version: 2, drained: false }],
		}),
	).toMatchObject({ ok: false });
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: result.value.digest,
			writers: [
				{ version: 1, drained: false },
				{ version: 2, drained: false },
			],
		}),
	).toMatchObject({ ok: false });
	expect(
		selectReleaseReader(result.value, {
			mode: "active",
			expectedDigest: result.value.digest,
			writers: [
				{ version: 1, drained: true },
				{ version: 2, drained: false },
			],
		}),
	).toMatchObject({ ok: true, value: { read: "release", write: true } });
	expect(store.appendCalls).toBe(1);
});

it("requires trusted normalized-content verification even when one stored digest matches", async () => {
	const store = new MemoryEventStore();
	const [original] = CORPUS;
	if (!original) throw new Error("missing corpus");
	const record = fromJson(FreightRecordSchema, original.data);
	const manifest = record.manifest;
	const file = manifest?.artifacts[0];
	if (!file || !manifest) throw new Error("missing manifest");
	file.name = "application.index";
	record.freightId = freightIdentity(manifest).freightId;
	await store.append(
		CD_STREAMS.freight(record.freightId),
		[{ ...original, data: toJson(FreightRecordSchema, record) }],
		opts,
	);
	const input = {
		store,
		tenant: TENANT,
		resolve: async () => ({
			release: JSON.stringify({
				app: "shop",
				version: "1.0.0",
				v: 1,
				members: [
					{
						key: "web",
						type: "static",
						os: "portable",
						arch: "universal",
						entry: "index.html",
						content: file.digest,
					},
				],
			}),
			evidenceDigest: digestOf("proof"),
		}),
	};
	expect(await projectReleaseUpgrade(input)).toMatchObject({
		ok: true,
		value: { freight: [{ status: "legacy-unbound" }] },
	});
	expect(
		await projectReleaseUpgrade({
			...input,
			verifyNormalized: async () => false,
		}),
	).toMatchObject({
		ok: true,
		value: { freight: [{ status: "legacy-unbound" }] },
	});
	expect(
		await projectReleaseUpgrade({
			...input,
			verifyNormalized: async (release, key, projected) =>
				release.app === "shop" &&
				key === "web" &&
				freightIdentity(projected).freightId === record.freightId,
		}),
	).toMatchObject({ ok: true, value: { freight: [{ status: "bound" }] } });
});
