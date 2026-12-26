import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { HoboManifest } from "@hobo/bindles";
import {
	ArtifactKind,
	type BuildId,
	BuildManifestRecordSchema,
	BuildRecordSchema,
	BuildSubject,
	type CampId,
	type DeltaId,
	type DeltaLedger,
	type DeltaRecord,
	DeltaRecordSchema,
	type PromotionId,
	type PromotionRecord,
	PromotionState,
	type SetId,
	SetOrigin,
	type SetRecord,
	SetRecordSchema,
} from "@hobo/cd-core";
import { createSimulatedRealizer } from "@hobo/cd-core/compose";
import {
	createResolvedDeploymentSet,
	DEPLOYMENT_PLAN_SCHEMA,
	publishRelease,
	releaseStatuses,
	stopRelease,
} from "@hobo/control-plane";
import type { PrincipalRef } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import {
	canonicalManifestHash,
	parseManifest,
	serializeManifest,
} from "@hobo-labs/sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
} from "../src/cd-application.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import {
	createCdReleaseAdmission,
	openHomeReleases,
} from "../src/cd-release-admission.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { campIdOf } from "../src/cd-topology.js";
import type { ReleaseStore } from "../src/release-operations.js";
import { admittingRelease } from "./helpers/release-record.js";
import { releaseStore } from "./helpers/release-store.js";
import { ctx } from "./support/cd-fakes.js";

const OPERATOR: PrincipalRef = { kind: "user", id: "user:operator" };
const FIRST = campIdOf("deploy", "first");
const SECOND = campIdOf("deploy", "second");
const now = Date.UTC(2026, 10, 12);
const stop = {
	application: "sample",
	cause: "operator",
	reportedBy: "fixture operator",
	detail: "fixture incident",
} as const;

const manifest = (revision: string, annotations?: JsonObject) =>
	parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "application", version: revision },
		resources: {
			application: {
				type: "data.v1",
				port: `hobo:${APPLICATION_PORT}`,
				...(annotations && { annotations }),
			},
		},
	});
const release = { application: "sample", modelSignIn: "local" };
const sample = (revision: string) => manifest(revision, { release });

async function station() {
	const home = await mkdtemp(join(tmpdir(), "cd-release-"));
	const topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [FIRST, SECOND].map((campId) => ({
				campId,
				yardId: "deploy",
				provider: APPLICATION_PROVIDER,
				envType: "production",
			})),
		}),
	);
	let time = now;
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: false,
		now: () => time,
		topologyFiles: [topology],
		realizers: { conductor: () => createSimulatedRealizer() },
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const releases = openHomeReleases(home);
	onTestFinished(async () => {
		releases.close();
		await opened.value.close();
		await rm(home, { recursive: true, force: true });
	});
	const { cd, ctx, host, conductor } = opened.value;
	const { store } = releases;

	async function record(declared: HoboManifest, bindle = "sample") {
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
					bindle,
					declarationHash: canonicalManifestHash(declared),
					artifacts: [artifact],
				}),
			},
			ctx,
		);
		if (!build.ok) throw new Error(JSON.stringify(build.reasons));
		return build.value.buildId;
	}

	async function settle() {
		for (let pass = 0; pass < 20; pass++) {
			time += 5 * 60_000;
			await cd.promotions.tick(ctx);
			await cd.rollouts.tick(ctx);
			for (const campId of [FIRST, SECOND])
				if (await cd.desired.current(campId))
					await conductor([campId]).reconcileOnce(campId, ctx);
			await cd.verification.tick(ctx);
		}
	}

	const outcomeOf = (promotion: PromotionRecord | undefined) => ({
		state: PromotionState[promotion?.state ?? 0],
		codes: promotion?.reasons.map(({ code }) => code) ?? [],
	});

	async function promote(
		buildId: string,
		campId: CampId = FIRST,
		options: { intent?: "down"; proposal?: true } = {},
	) {
		const requested = await cd.promotions.promote(
			{
				buildId: buildId as BuildId,
				targets: [campId],
				idempotencyKey: randomUUID(),
				...options,
			},
			ctx,
		);
		if (!requested.ok) throw new Error(JSON.stringify(requested.reasons));
		await settle();
		const id = requested.value.promotionId as PromotionId;
		return { id, ...outcomeOf(await cd.promotions.get(id)) };
	}

	return {
		cd,
		host,
		store,
		record,
		settle,
		promote,
		outcome: async (id: PromotionId) => outcomeOf(await cd.promotions.get(id)),
		current: async (campId: CampId = FIRST) =>
			(await cd.desired.current(campId))?.buildId,
		installs: async () =>
			(await releaseStatuses(store, now)).map((s) => s.activeInstalls),
	};
}

const publish = (
	store: ReleaseStore,
	declared: HoboManifest,
	change: JsonObject = {},
) =>
	publishRelease(
		store,
		admittingRelease(declared, APPLICATION_PROVIDER, now, change),
		OPERATOR,
	);

it("refuses a promotion of a gated app that has no release record", async () => {
	const { record, promote, current } = await station();
	const refused = await promote(await record(sample("1")));
	expect(refused.state).toBe("REJECTED");
	expect(refused.codes).toEqual([
		"promotion-gate-denied",
		"release.record-missing",
	]);
	expect(await current()).toBeUndefined();
});

it("names the release reasons when no provider can host a gated app", async () => {
	const { record, promote } = await station();
	const unhosted = parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: {
			server: { type: "data.v1", port: "kv", annotations: { release } },
		},
	});
	expect((await promote(await record(unhosted))).codes).toEqual([
		"promotion-resolve-failed",
		"release.record-missing",
		"planning-plan-rejected",
	]);
});

it("admits the verified bundle once and refuses the next Camp at the limit", async () => {
	const { store, record, promote, current, installs } = await station();
	const build = await record(sample("1"));
	await publish(store, sample("1"));
	expect((await promote(build)).state).toBe("PROMOTED");
	expect(await current()).toBe(build);
	expect(await installs()).toEqual([1]);
	expect((await promote(build, SECOND)).codes).toContain(
		"release.limit-reached",
	);
	expect(await current(SECOND)).toBeUndefined();
	expect(
		(await promote(await record(manifest("1"), "plain"), SECOND)).state,
	).toBe("PROMOTED");
	expect(await installs()).toEqual([1]);
});

it("refuses an application package that carries the name of a released app", async () => {
	const { store, record, promote, current } = await station();
	const packaged = await record(manifest("1"));
	await publish(store, sample("1"));
	expect((await promote(packaged)).codes).toEqual([
		"promotion-gate-denied",
		"release.declaration-missing",
	]);
	expect(await current()).toBeUndefined();
});

it("refuses a declaration it cannot read instead of waiting", async () => {
	const { record, promote } = await station();
	const unreadable = manifest("1", { release: { application: "sample" } });
	const refused = await promote(await record(unreadable));
	expect(refused.state).toBe("REJECTED");
	expect(refused.codes).toContain("release.check-failed");
});

it("restores the bundle a Camp ran before the app was gated", async () => {
	const { host, store, record, promote, current } = await station();
	const before = await record(manifest("0"));
	const gated = await record(sample("1"));
	expect((await promote(before)).state).toBe("PROMOTED");
	await publish(store, sample("1"));
	expect((await promote(gated)).state).toBe("PROMOTED");
	await stopRelease(store, stop, OPERATOR);
	const back = await runCdDeploySubcommand(host, ["rollback"], {
		camp: FIRST,
		reason: "fixture",
		format: "json",
	});
	expect(back.ok, JSON.stringify(back)).toBe(true);
	expect(await current()).toBe(before);
});

it("puts a stopped install back when its removal fails", async () => {
	const { cd, store, record, promote, current } = await station();
	const first = await record(sample("1"));
	await publish(store, sample("1"));
	await promote(first);
	await stopRelease(store, stop, OPERATOR);
	const removal = await promote(first, FIRST, { intent: "down" });
	expect(removal.codes).toContain("rollback-delta-opened");
	expect(await current()).toBe(first);
	expect((await cd.desired.current(FIRST))?.origin).toBe(SetOrigin.ROLLBACK);
});

it.each([
	["an application package", "plain", manifest("1")],
	[
		"an image that no release covers",
		"image",
		manifest("2", { dependency: { image: "registry.test/other" } }),
	],
])(
	"frees the place when %s replaces the install",
	async (_kind, name, other) => {
		const { store, record, promote, current, installs } = await station();
		const gated = await record(sample("1"));
		await publish(store, sample("1"));
		await promote(gated);
		expect(await installs()).toEqual([1]);
		expect((await promote(await record(other, name))).state).toBe("PROMOTED");
		expect(await installs()).toEqual([0]);
		expect((await promote(gated, SECOND)).state).toBe("PROMOTED");
		expect(await current(SECOND)).toBe(gated);
		expect(await installs()).toEqual([1]);
	},
);

it("refuses a promotion that was waiting for approval when the release stopped", async () => {
	const { host, store, record, promote, settle, outcome, current, installs } =
		await station();
	await publish(store, sample("1"));
	const waiting = await promote(await record(sample("1")), FIRST, {
		proposal: true,
	});
	expect(waiting.state).toBe("AWAITING_APPROVAL");
	await stopRelease(store, stop, OPERATOR);
	const approved = await runCdDeploySubcommand(host, ["approve", waiting.id], {
		format: "json",
	});
	expect(approved.ok, JSON.stringify(approved)).toBe(true);
	await settle();
	expect(await outcome(waiting.id)).toEqual({
		state: "REJECTED",
		codes: ["promotion-gate-denied", "release.stopped"],
	});
	expect(await current()).toBeUndefined();
	expect(await installs()).toEqual([0]);
});

it("lets a stopped install roll back to an admitted bundle", async () => {
	const { host, store, record, promote, current, installs } = await station();
	const first = await record(sample("1"));
	const second = await record(sample("2"));
	await publish(store, sample("1"));
	expect((await promote(first)).state).toBe("PROMOTED");
	await publish(store, sample("2"), { version: 2 });
	expect((await promote(second)).state).toBe("PROMOTED");
	await stopRelease(store, stop, OPERATOR);
	expect((await promote(await record(sample("3")))).codes).toContain(
		"release.stopped",
	);
	expect(await current()).toBe(second);
	const back = await runCdDeploySubcommand(host, ["rollback"], {
		camp: FIRST,
		reason: "fixture",
		format: "json",
	});
	expect(back.ok, JSON.stringify(back)).toBe(true);
	expect(await current()).toBe(first);
	expect(await installs()).toEqual([1]);
});

function ledger(serving: boolean, subject = BuildSubject.BINDLE) {
	const store = releaseStore();
	const build = create(BuildRecordSchema, {
		buildId: "build",
		manifest: { subject },
	});
	const apply = vi.fn<DeltaLedger["apply"]>(async () => ({
		ok: true,
		value: create(SetRecordSchema),
	}));
	const resolved = (deployed: boolean) =>
		createResolvedDeploymentSet({
			tenant: "local",
			environment: "production",
			campId: FIRST,
			plan: {
				schema: DEPLOYMENT_PLAN_SCHEMA,
				resources: [],
				dependencyOrder: [],
				objective: "min-cost",
			},
			matches: deployed
				? [
						{
							resource: "application",
							port: `hobo:${APPLICATION_PORT}`,
							providerId: APPLICATION_PROVIDER,
							rationale: "fixture",
						},
					]
				: [],
			gatekeeper: {
				decision: "allow",
				gatekeeperDecisionId: "gate",
				obligations: [],
				decidedAt: new Date(now).toISOString(),
			},
		});
	function get(id: SetId): Promise<SetRecord | undefined>;
	function get(id: DeltaId): Promise<DeltaRecord | undefined>;
	async function get(): Promise<SetRecord | DeltaRecord | undefined> {
		return create(DeltaRecordSchema, { buildId: "build" });
	}
	const unused = async () => {
		throw new Error("unused");
	};
	const onStoreError = vi.fn();
	const wrap = (
		releases: ReleaseStore,
		declared: readonly HoboManifest[] = [sample("1")],
	) => {
		const { desired } = createCdReleaseAdmission({
			desired: () => ledgerState,
			store: releases,
			tenant: "local",
			now: () => now,
			build: async () => build,
			declaration: async () => declared[0],
			onStoreError,
			station: "station",
		});
		const ledgerState = {
			open: unused,
			update: unused,
			reject: unused,
			pending: unused,
			decision: unused,
			resolved: unused,
			status: unused,
			history: unused,
			changes: async function* () {},
			get,
			current: async () =>
				serving ? create(SetRecordSchema, { origin: SetOrigin.UP }) : undefined,
			apply,
		};
		const wrapped = desired(ledgerState);
		return (origin: SetOrigin, deployed = true) =>
			wrapped.apply(
				{
					deltaId: "delta" as DeltaId,
					gateDecisionId: "gate",
					resolved: resolved(deployed),
					origin,
				},
				ctx,
			);
	};
	return { store, apply, wrap, onStoreError };
}

it.each([
	["an empty Camp", false],
	["a Camp that runs another application", true],
])("gives a failed apply its place back in %s", async (_camp, serving) => {
	const { store, apply, wrap } = ledger(serving);
	await publish(store, sample("1"));
	apply.mockResolvedValueOnce({ ok: false, reasons: [] });
	expect((await wrap(store)(SetOrigin.PROMOTION)).ok).toBe(false);
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(0);
	apply.mockRejectedValueOnce(new Error("journal"));
	await expect(wrap(store)(SetOrigin.PROMOTION)).rejects.toThrow("journal");
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(0);
});

it("does not check a Rail, which deploys nothing", async () => {
	const { store, wrap } = ledger(false, BuildSubject.RAIL);
	await publish(store, sample("1"));
	expect((await wrap(store, [])(SetOrigin.PROMOTION)).ok).toBe(true);
});

it("frees the place when a rollback leaves the Camp empty", async () => {
	const { store, wrap } = ledger(false);
	const run = wrap(store);
	await publish(store, sample("1"));
	await run(SetOrigin.PROMOTION);
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(1);
	await stopRelease(store, stop, OPERATOR);
	expect((await run(SetOrigin.ROLLBACK, false)).ok).toBe(true);
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(0);
});

it("frees the place on the next check when it failed at the removal", async () => {
	const { store, wrap, onStoreError } = ledger(false);
	await publish(store, sample("1"));
	let locked = false;
	const run = wrap({
		read: (...args) => store.read(...args),
		append: async (...args) => {
			if (locked) throw new Error("locked");
			return store.append(...args);
		},
	});
	await run(SetOrigin.PROMOTION);
	locked = true;
	await run(SetOrigin.TEARDOWN);
	expect(onStoreError).toHaveBeenCalledOnce();
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(1);
	locked = false;
	await stopRelease(store, stop, OPERATOR);
	expect((await run(SetOrigin.PROMOTION)).ok).toBe(false);
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(0);
});

it("checks again when the Set is applied", async () => {
	const { store, apply, wrap } = ledger(false);
	const run = wrap(store);
	await publish(store, sample("1"));
	await run(SetOrigin.PROMOTION);
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(1);
	await stopRelease(store, stop, OPERATOR);
	apply.mockClear();
	expect(await run(SetOrigin.PROMOTION)).toMatchObject({
		ok: false,
		reasons: [{ code: "release.stopped", subject: FIRST }],
	});
	expect(apply).not.toHaveBeenCalled();
	expect((await releaseStatuses(store, now))[0]?.activeInstalls).toBe(0);
});

it("refuses a build without a declaration only where a release is recorded", async () => {
	const { store, apply, wrap } = ledger(true);
	const run = wrap(store, []);
	expect((await run(SetOrigin.ROLLBACK)).ok).toBe(true);
	await publish(store, sample("1"));
	expect(await run(SetOrigin.ROLLBACK)).toMatchObject({
		ok: false,
		reasons: [{ code: "release.declaration-missing" }],
	});
	expect(apply).toHaveBeenCalledOnce();
});

it("moves a running install by failover while the release is stopped", async () => {
	const { store, wrap } = ledger(false);
	const run = wrap(store);
	await publish(store, sample("1"));
	await stopRelease(store, stop, OPERATOR);
	expect((await run(SetOrigin.FAILOVER)).ok).toBe(true);
	expect((await run(SetOrigin.UP)).ok).toBe(false);
});

it("deploys an app without a release when the records cannot be read", async () => {
	const { apply, wrap, onStoreError } = ledger(false);
	const unreadable: ReleaseStore = {
		read() {
			throw new Error("unreadable");
		},
		append: async () => {
			throw new Error("unreadable");
		},
	};
	const plain = parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: { data: { type: "data.v1", port: "kv" } },
	});
	expect((await wrap(unreadable, [plain])(SetOrigin.PROMOTION)).ok).toBe(true);
	expect(onStoreError).not.toHaveBeenCalled();
	apply.mockClear();
	expect(await wrap(unreadable)(SetOrigin.PROMOTION)).toMatchObject({
		ok: false,
		reasons: [{ code: "release.check-failed" }],
	});
	expect(apply).not.toHaveBeenCalled();
});

it("removes an install even when the release records cannot be read", async () => {
	const { wrap, onStoreError } = ledger(true);
	const failure = new Error("unreadable");
	const run = wrap({
		read() {
			throw failure;
		},
		append: async () => {
			throw failure;
		},
	});
	expect((await run(SetOrigin.TEARDOWN)).ok).toBe(true);
	expect(onStoreError).toHaveBeenCalledWith(failure);
});
