import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type BuildId,
	BuildManifestRecordSchema,
	CampConditionRecordSchema,
	CampConditionType,
	type CampId,
	CD_EVENTS,
	CD_STREAMS,
	ComplianceRecordSchema,
	ComplianceState,
	ConditionStatus,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SignalSource,
} from "@hobo/cd-core";
import { createSimulatedRealizer } from "@hobo/cd-core/compose";
import { statusEventsFor } from "@hobo/cd-core/reconcile";
import { type EventInput, type JsonObject, readJournal } from "@hobo/core";
import {
	canonicalManifestHash,
	parseManifest,
	serializeManifest,
} from "@hobo-labs/sdk";
import { onTestFinished } from "vitest";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
} from "../../src/cd-application.js";
import { openCdRuntime } from "../../src/cd-runtime.js";
import { campIdOf } from "../../src/cd-topology.js";

export const GOVERNED = campIdOf("deploy", "prod");
export const QUIET = campIdOf("deploy", "quiet");
const HOUR = 3600000;

export async function governanceHome() {
	const home = await mkdtemp(join(tmpdir(), "hobo-governance-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [GOVERNED, QUIET].map((campId) => ({
				campId,
				yardId: "deploy",
				provider: APPLICATION_PROVIDER,
				envType: "production",
			})),
		}),
	);
	return { home, topology };
}

export async function openGovernanceJournal(
	{ home, topology }: Awaited<ReturnType<typeof governanceHome>>,
	now: () => number = Date.now,
) {
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: false,
		now,
		topologyFiles: [topology],
		realizers: { conductor: () => createSimulatedRealizer() },
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { cd, ctx, store, host, close } = opened.value;
	const { governance } = host;
	if (!governance) throw new Error("no governance state");

	async function append(stream: string, events: readonly EventInput[]) {
		let expectedSeq = 0;
		for await (const event of store.read(stream)) expectedSeq = event.seq;
		await store.append(stream, [...events], {
			expectedSeq,
			tenant: ctx.tenant,
			actor: ctx.principal,
		});
	}

	return {
		cd,
		ctx,
		store,
		governance,
		append,
		close,
		async observedAt() {
			let latest = "0";
			for await (const { position } of readJournal(store, {
				filter: { streamId: CD_STREAMS.campStatus(GOVERNED) },
				tenant: ctx.tenant,
			}))
				latest = position.toString();
			return latest;
		},
		observe: (
			drifted: readonly string[],
			fenceToken = "1",
			status = ReconcileStatus.CONVERGED,
		) =>
			append(
				CD_STREAMS.campStatus(GOVERNED),
				statusEventsFor(
					create(ReconcileObservationRecordSchema, {
						campId: GOVERNED,
						setId: "set-1",
						reconcilerId: "conductor:seed",
						fenceToken,
						status,
						observedAt: new Date(now()).toISOString(),
						resources: drifted.map((resource) => ({
							resource,
							kind: "service",
							driftKind: "changed:image",
						})),
					}),
					randomUUID(),
				),
			),
		comply: (
			violated: readonly string[],
			candidate = false,
			state = violated.length
				? ComplianceState.NONCOMPLIANT
				: ComplianceState.COMPLIANT,
			observationPosition = "0",
		) =>
			append(CD_STREAMS.compliance(GOVERNED), [
				{
					type: CD_EVENTS.ComplianceObserved,
					data: toJson(
						ComplianceRecordSchema,
						create(ComplianceRecordSchema, {
							campId: GOVERNED,
							candidate,
							state,
							observationPosition,
							findings: [
								{
									rule: "encrypted",
									resource: "bucket",
									state: ComplianceState.COMPLIANT,
								},
								...violated.map((resource) => ({
									rule: "no-public-access",
									resource,
									state: ComplianceState.NONCOMPLIANT,
								})),
							],
							evaluatedAt: new Date(now()).toISOString(),
						}),
					) as JsonObject,
					meta: { idempotencyKey: randomUUID() },
				},
			]),
		async ready(healthy: boolean) {
			const observed = await cd.inventory.observe(
				{
					campId: GOVERNED,
					source: SignalSource.HEALTH_SOURCE,
					claims: [],
					conditions: [
						create(CampConditionRecordSchema, {
							type: CampConditionType.READY,
							status: healthy ? ConditionStatus.TRUE : ConditionStatus.FALSE,
							reason: healthy ? "probe-passed" : "probe-failed",
						}),
					],
				},
				ctx,
			);
			if (!observed.ok) throw new Error(JSON.stringify(observed.reasons));
		},
		async propose(targets: readonly CampId[] = [GOVERNED]) {
			const declared = parseManifest({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "application", version: "1" },
				resources: {
					application: { type: "data.v1", port: `hobo:${APPLICATION_PORT}` },
				},
			});
			const artifact = await cd.artifacts.put(
				Buffer.from(serializeManifest(declared)),
				{
					name: "bindle.declaration",
					kind: ArtifactKind.SOURCE_TREE,
					mediaType: "application/json",
				},
				ctx,
			);
			const build = await cd.ingest.manifest(
				{
					manifest: create(BuildManifestRecordSchema, {
						schemaVersion: "hobo.cd.build-manifest/v1",
						bindle: "sample",
						declarationHash: canonicalManifestHash(declared),
						artifacts: [artifact],
					}),
				},
				ctx,
			);
			if (!build.ok) throw new Error(JSON.stringify(build.reasons));
			const requested = await cd.promotions.promote(
				{
					buildId: build.value.buildId as BuildId,
					targets: [...targets],
					idempotencyKey: randomUUID(),
					proposal: true,
				},
				ctx,
			);
			if (!requested.ok) throw new Error(JSON.stringify(requested.reasons));
			for (let pass = 0; pass < 5; pass += 1) await cd.promotions.tick(ctx);
			return requested.value.promotionId;
		},
		async replay(promotionId: string, beforeApproval: () => Promise<void>) {
			const copy = `${promotionId}-delayed`;
			const events: EventInput[] = [];
			for await (const { type, data } of store.read(
				CD_STREAMS.promotion(promotionId),
			))
				events.push({
					type,
					data: JSON.parse(
						JSON.stringify(data)
							.replaceAll(promotionId, copy)
							.replaceAll(QUIET, GOVERNED),
					),
					meta: { idempotencyKey: randomUUID() },
				});
			const asked = events.findIndex(({ data }) =>
				JSON.stringify(data).includes("approval-requested"),
			);
			await append(CD_STREAMS.promotion(copy), events.slice(0, asked));
			await beforeApproval();
			await append(CD_STREAMS.promotion(copy), events.slice(asked));
			return copy;
		},
	};
}

export async function seedGovernance(
	place: Awaited<ReturnType<typeof governanceHome>>,
) {
	const at = Date.now() - 13 * HOUR;
	const journal = await openGovernanceJournal(place, () => at);
	try {
		await journal.observe(["web", "worker"]);
		await journal.comply(["bucket"]);
		await journal.ready(false);
		return { promotionId: await journal.propose() };
	} finally {
		await journal.close();
	}
}
