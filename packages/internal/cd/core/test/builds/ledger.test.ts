import { describe, expect, it } from "vitest";
import {
	BuildOrigin,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import {
	BUILD_METRIC,
	BUILD_REASON,
	createBuildLedger,
} from "../../src/builds/index.js";
import { CD_DEFAULTS, CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import type { BuildLedger } from "../../src/ports.js";
import { manifest, verification } from "./builders.js";
import {
	AGENT,
	camp,
	clock,
	context,
	FakeAuthorizer,
	fid,
	HOUR,
	MapArtifactVerifier,
	MemoryEventStore,
	RecordingTelemetry,
	TENANT,
} from "./fakes.js";

const PROD = camp("prod-eu");

function harness(options: { authorizer?: FakeAuthorizer | null } = {}) {
	const store = new MemoryEventStore();
	const time = clock();
	const telemetry = new RecordingTelemetry();
	const artifacts = new MapArtifactVerifier();
	for (const item of manifest().artifacts)
		artifacts.register(item.coordinate, item.digest);
	const authorizer =
		options.authorizer === null
			? undefined
			: (options.authorizer ?? new FakeAuthorizer());
	const base = { store, tenant: TENANT, now: time.now, artifacts, telemetry };
	const ledger = createBuildLedger(authorizer ? { ...base, authorizer } : base);
	return {
		store,
		time,
		telemetry,
		artifacts,
		authorizer,
		ledger,
		ctx: context(time.now),
	};
}

async function recorded(ledger: BuildLedger, ctx: ReturnType<typeof context>) {
	const outcome = await ledger.record(
		{ manifest: manifest(), origin: BuildOrigin.MANIFEST },
		ctx,
	);
	if (!outcome.ok) throw new Error(JSON.stringify(outcome.reasons));
	return outcome.value;
}

describe("createBuildLedger record", () => {
	it("records verified builds once and finds it by id, alias and list", async () => {
		const { ledger, ctx, store, telemetry } = harness();
		const first = await recorded(ledger, ctx);
		const again = await recorded(ledger, ctx);
		expect(again).toEqual(first);
		const id = fid(first.buildId);
		expect(
			store.events(CD_STREAMS.build(id)).map((event) => event.type),
		).toEqual([CD_EVENTS.BuildRecorded]);
		expect(await ledger.get(id)).toEqual(first);
		expect(await ledger.getByAlias(first.alias)).toEqual(first);
		expect(await ledger.list({ bindle: "shop" })).toEqual([first]);
		expect(await ledger.list({ bindle: "other" })).toEqual([]);
		expect(await ledger.list({ labels: { team: "storefront" } })).toEqual([
			first,
		]);
		expect(await ledger.isUsable(id)).toBe(true);
		expect(first.recordedBy).toBe("user:ops@acme");
		expect(first.recordedAt).toBe(new Date(ctx.now()).toISOString());
		expect(telemetry.count(BUILD_METRIC.recorded)).toBe(1);
	});

	it("a fresh ledger over the same journal rebuilds the same state (replay)", async () => {
		const { ledger, ctx, store, artifacts, telemetry, time } = harness();
		const record = await recorded(ledger, ctx);
		const replayed = createBuildLedger({
			store,
			tenant: TENANT,
			now: time.now,
			artifacts,
			telemetry,
		});
		expect(await replayed.getByAlias(record.alias)).toEqual(record);
		expect(await replayed.list()).toEqual([record]);
	});

	it("unverified or mismatched digests are refused with typed reasons", async () => {
		const { ledger, ctx, store, artifacts, telemetry } = harness();
		artifacts.known.delete("store://web");
		artifacts.register(
			"store://api",
			"sha256:0000000000000000000000000000000000000000000000000000000000000000",
		);
		const outcome = await ledger.record(
			{ manifest: manifest(), origin: BuildOrigin.MANIFEST },
			ctx,
		);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.reasons.map((reason) => reason.code)).toEqual([
			BUILD_REASON.artifactsUnverified,
			"artifact-digest-mismatch",
			"artifact-unverified",
		]);
		expect(outcome.reasons[0]?.remediation).not.toBe("");
		expect(store.appendCalls).toBe(0);
		expect(telemetry.count(BUILD_METRIC.refused)).toBe(1);
	});

	it("refuses an invalid manifest before calling the artifact verifier", async () => {
		const { ledger, ctx, artifacts } = harness();
		const outcome = await ledger.record(
			{
				manifest: manifest({ declarationHash: "nope" }),
				origin: BuildOrigin.MANIFEST,
			},
			ctx,
		);
		expect(outcome.ok).toBe(false);
		expect(artifacts.calls).toBe(0);
	});

	it("refuses an UNSPECIFIED origin", async () => {
		const { ledger, ctx } = harness();
		const outcome = await ledger.record(
			{ manifest: manifest(), origin: BuildOrigin.UNSPECIFIED },
			ctx,
		);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			BUILD_REASON.originInvalid,
		);
	});
});

describe("yank (I13)", () => {
	it("a yanked build is unusable and can be neither qualified nor approved", async () => {
		const { ledger, ctx, store } = harness();
		const record = await recorded(ledger, ctx);
		const id = fid(record.buildId);
		const yanked = await ledger.yank(id, "CVE-2026-0001", ctx);
		expect(yanked.ok).toBe(true);
		expect(await ledger.isUsable(id)).toBe(false);
		const again = await ledger.yank(id, "CVE-2026-0001", ctx);
		expect(again.ok).toBe(true);
		expect(
			store.events(CD_STREAMS.build(id)).map((event) => event.type),
		).toEqual([CD_EVENTS.BuildRecorded, CD_EVENTS.BuildYanked]);
		const qualified = await ledger.qualify(
			{
				buildId: id,
				campId: PROD,
				pipeline: "shop",
				node: "prod",
				result: verification(id, PROD),
			},
			ctx,
		);
		expect(!qualified.ok && qualified.reasons[0]?.code).toBe(
			BUILD_REASON.yanked,
		);
		const approved = await ledger.bypass(
			{
				buildId: id,
				campId: PROD,
				reason: "hotfix",
				expiresAtMs: ctx.now() + HOUR,
			},
			ctx,
		);
		expect(!approved.ok && approved.reasons[0]?.code).toBe(BUILD_REASON.yanked);
	});

	it("refuses to yank unknown builds or without a reason", async () => {
		const { ledger, ctx } = harness();
		const missing = await ledger.yank(fid("sha256:nope"), "x", ctx);
		expect(!missing.ok && missing.reasons[0]?.code).toBe(BUILD_REASON.notFound);
		const record = await recorded(ledger, ctx);
		const blank = await ledger.yank(fid(record.buildId), "  ", ctx);
		expect(!blank.ok && blank.reasons[0]?.code).toBe(
			BUILD_REASON.reasonRequired,
		);
	});

	it("an agent principal can only propose a yank", async () => {
		const { ledger, ctx, time } = harness();
		const record = await recorded(ledger, ctx);
		const outcome = await ledger.yank(
			fid(record.buildId),
			"suspicious",
			context(time.now, AGENT),
		);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			BUILD_REASON.proposalOnly,
		);
		expect(await ledger.isUsable(fid(record.buildId))).toBe(true);
	});
});

describe("qualify accepts only PASS", () => {
	it.each([
		VerificationVerdict.FAIL,
		VerificationVerdict.INCONCLUSIVE,
		VerificationVerdict.UNSPECIFIED,
	])("refuses verdict %s", async (verdict) => {
		const { ledger, ctx } = harness();
		const id = fid((await recorded(ledger, ctx)).buildId);
		const outcome = await ledger.qualify(
			{
				buildId: id,
				campId: PROD,
				pipeline: "shop",
				node: "prod",
				result: verification(id, PROD, verdict),
			},
			ctx,
		);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			BUILD_REASON.verificationNotPass,
		);
		expect(await ledger.qualifications(id)).toEqual([]);
	});

	it("refuses a PASS for another build or Camp", async () => {
		const { ledger, ctx } = harness();
		const id = fid((await recorded(ledger, ctx)).buildId);
		const other = await ledger.qualify(
			{
				buildId: id,
				campId: PROD,
				pipeline: "shop",
				node: "prod",
				result: verification("sha256:other", PROD),
			},
			ctx,
		);
		expect(!other.ok && other.reasons[0]?.code).toBe(
			BUILD_REASON.verificationMismatch,
		);
		const camp = await ledger.qualify(
			{
				buildId: id,
				campId: PROD,
				pipeline: "shop",
				node: "prod",
				result: verification(id, "staging"),
			},
			ctx,
		);
		expect(!camp.ok && camp.reasons[0]?.code).toBe(
			BUILD_REASON.verificationMismatch,
		);
	});

	it("records a PASS qualification once", async () => {
		const { ledger, ctx, telemetry } = harness();
		const id = fid((await recorded(ledger, ctx)).buildId);
		const input = {
			buildId: id,
			campId: PROD,
			pipeline: "shop",
			node: "prod",
			result: verification(id, PROD),
		};
		const first = await ledger.qualify(input, ctx);
		const second = await ledger.qualify(input, ctx);
		expect(first.ok && second.ok).toBe(true);
		const list = await ledger.qualifications(id);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			campId: PROD,
			pipeline: "shop",
			node: "prod",
			verificationId: `ver-${PROD}`,
		});
		expect(telemetry.count(BUILD_METRIC.qualified)).toBe(1);
	});
});

describe("approve (expiring, governed hotfix bypass)", () => {
	it("records an expiring approval with the policy decision id", async () => {
		const { ledger, ctx, authorizer } = harness();
		const id = fid((await recorded(ledger, ctx)).buildId);
		const outcome = await ledger.bypass(
			{
				buildId: id,
				campId: PROD,
				reason: "hotfix INC-12",
				expiresAtMs: ctx.now() + 2 * HOUR,
			},
			ctx,
		);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.value.decisionId).toBe("dec-1");
		expect(outcome.value.expiresAt).toBe(
			new Date(ctx.now() + 2 * HOUR).toISOString(),
		);
		expect(authorizer?.calls.map((call) => call.action)).toEqual([
			"build.bypass",
		]);
		expect(await ledger.bypasses(id)).toEqual([outcome.value]);
	});

	it("a retried approve records one approval (I12)", async () => {
		const { ledger, ctx, telemetry } = harness();
		const id = fid((await recorded(ledger, ctx)).buildId);
		const input = {
			buildId: id,
			campId: PROD,
			reason: "hotfix INC-12",
			expiresAtMs: ctx.now() + 2 * HOUR,
		};
		const first = await ledger.bypass(input, ctx);
		const again = await ledger.bypass(input, ctx);
		expect(first.ok && again.ok).toBe(true);
		expect(again).toEqual(first);
		expect(await ledger.bypasses(id)).toHaveLength(1);
		expect(telemetry.count(BUILD_METRIC.bypassed)).toBe(1);
	});

	it("yank fails closed without an authorizer (I10)", async () => {
		const { ledger, ctx } = harness({ authorizer: null });
		const id = fid((await recorded(ledger, ctx)).buildId);
		const outcome = await ledger.yank(id, "CVE-2026-0001", ctx);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			BUILD_REASON.ungoverned,
		);
		expect(await ledger.isUsable(id)).toBe(true);
	});

	it("refuses expiry in the past or beyond the hotfix maximum", async () => {
		const { ledger, ctx } = harness();
		const id = fid((await recorded(ledger, ctx)).buildId);
		const past = await ledger.bypass(
			{ buildId: id, campId: PROD, reason: "x", expiresAtMs: ctx.now() },
			ctx,
		);
		expect(!past.ok && past.reasons[0]?.code).toBe(BUILD_REASON.approvalExpiry);
		const long = await ledger.bypass(
			{
				buildId: id,
				campId: PROD,
				reason: "x",
				expiresAtMs: ctx.now() + CD_DEFAULTS.hotfixApprovalMaxMs + 1,
			},
			ctx,
		);
		expect(!long.ok && long.reasons[0]?.code).toBe(BUILD_REASON.approvalExpiry);
	});

	it("fails closed without an authorizer and for proposal-only principals", async () => {
		const ungoverned = harness({ authorizer: null });
		const id = fid((await recorded(ungoverned.ledger, ungoverned.ctx)).buildId);
		const outcome = await ungoverned.ledger.bypass(
			{
				buildId: id,
				campId: PROD,
				reason: "x",
				expiresAtMs: ungoverned.ctx.now() + HOUR,
			},
			ungoverned.ctx,
		);
		expect(!outcome.ok && outcome.reasons[0]?.code).toBe(
			BUILD_REASON.ungoverned,
		);

		const governed = harness();
		const gid = fid((await recorded(governed.ledger, governed.ctx)).buildId);
		const agent = await governed.ledger.bypass(
			{
				buildId: gid,
				campId: PROD,
				reason: "x",
				expiresAtMs: governed.ctx.now() + HOUR,
			},
			context(governed.time.now, AGENT),
		);
		expect(!agent.ok && agent.reasons[0]?.code).toBe(BUILD_REASON.proposalOnly);
		governed.authorizer?.denied.add("build.bypass");
		const denied = await governed.ledger.bypass(
			{
				buildId: gid,
				campId: PROD,
				reason: "x",
				expiresAtMs: governed.ctx.now() + HOUR,
			},
			governed.ctx,
		);
		expect(!denied.ok && denied.reasons.map((reason) => reason.code)).toEqual([
			BUILD_REASON.unauthorized,
			"policy-denied",
		]);
		expect(await governed.ledger.bypasses(gid)).toEqual([]);
	});
});
