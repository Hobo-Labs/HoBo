import { create } from "@bufbuild/protobuf";
import type { PrincipalRef } from "@hobo/core";
import { expect, it } from "vitest";
import {
	HealthSourceKind,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetOrigin,
	SetRecordSchema,
	VerificationStopCause,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import type {
	BuildId,
	CdAuthorizer,
	Outcome,
	RolloutId,
	SetId,
	VerificationId,
} from "../../src/ports.js";
import {
	camp,
	clock,
	context,
	fid,
	json,
	MemoryEventStore,
	MINUTE,
	OPERATOR,
	RecordingVerifyPort,
	ScriptedHealthSource,
	ScriptedTransport,
	samples,
	TENANT,
	thresholdSpec,
} from "../../src/testing/verification.js";
import {
	createVerificationCommands,
	createVerificationEngine,
	foldVerification,
	replayVerificationFromStore,
} from "../../src/verification/index.js";
import { READINESS_SUITE } from "../../src/verification/spec.js";

const CAMP = camp("camp-a");
const BUILD = fid("sha256:f1");
const DEPLOYMENT = {
	rolloutId: "rollout-1" as RolloutId,
	setId: "set-1" as SetId,
};
const AGENT: PrincipalRef = { kind: "agent", id: "agent-1" };
const UNKNOWN = `ver-${"0".repeat(32)}` as VerificationId;

function harness() {
	const store = new MemoryEventStore();
	const time = clock();
	const live = {
		setId: "set-1",
		buildId: BUILD as string,
		origin: SetOrigin.PROMOTION,
		observedSetId: "set-1",
		status: ReconcileStatus.CONVERGED,
		suiteOk: true,
		supported: true,
		deny: false,
		values: [0.01, 0.01, 0.01],
	};
	const desired = {
		async current() {
			return create(SetRecordSchema, {
				campId: CAMP,
				setId: live.setId,
				buildId: live.buildId,
				origin: live.origin,
			});
		},
		async status() {
			return create(ReconcileObservationRecordSchema, {
				campId: CAMP,
				setId: live.observedSetId,
				status: live.status,
			});
		},
	};
	const keys: Array<string | undefined> = [];
	const suites = new (class extends RecordingVerifyPort {
		override async supports() {
			return live.supported;
		}
		override async run(
			input: Parameters<RecordingVerifyPort["run"]>[0] &
				Readonly<{ idempotencyKey?: string }>,
		) {
			keys.push(input.idempotencyKey);
			return super.run(input);
		}
	})(() => live.suiteOk);
	const asked: string[] = [];
	const authorizer: CdAuthorizer = {
		async authorize(action, _subject, ctx) {
			asked.push(action);
			return live.deny
				? { ok: false, reasons: [] }
				: {
						ok: true,
						value: {
							decisionId: "decision-1",
							proposalOnly: ctx.principal.kind === "agent",
						},
					};
		},
	};
	const engine = () =>
		createVerificationEngine({
			store,
			tenant: TENANT,
			now: time.now,
			desired,
			sources: [
				new ScriptedHealthSource(HealthSourceKind.EXTENSION_1, () =>
					samples(live.values),
				),
			],
			suites,
			http: new ScriptedTransport(() => json(200, {})).transport,
		});
	const commands = createVerificationCommands({
		store,
		tenant: TENANT,
		now: time.now,
		desired,
		suites,
		authorizer,
	});
	const ctx = context(time.now);
	const start = (bound = true) =>
		engine().start(
			{
				spec: thresholdSpec({
					suites: [{ suite: "smoke" }, { suite: READINESS_SUITE }],
				}),
				campId: CAMP,
				buildId: BUILD,
				cohortAware: false,
				...(bound && { deployment: DEPLOYMENT }),
			},
			ctx,
		);
	const finish = async () => {
		time.advance(10 * MINUTE);
		return engine().tick(ctx);
	};
	const failed = async (bound = true) => {
		live.suiteOk = false;
		const id = await start(bound);
		await finish();
		live.suiteOk = true;
		return id;
	};
	const rerun = (
		verificationId: VerificationId,
		reason = "dependency restored",
		idempotencyKey = "key-1",
		as = ctx,
	) => commands.rerun({ verificationId, reason, idempotencyKey }, as);
	const count = () =>
		store.streamIds().reduce((n, id) => n + store.events(id).length, 0);
	return {
		store,
		time,
		live,
		keys,
		asked,
		engine,
		commands,
		ctx,
		start,
		finish,
		failed,
		rerun,
		count,
	};
}

type Harness = ReturnType<typeof harness>;

function value<T>(outcome: Outcome<T>): T {
	if (!outcome.ok)
		throw new Error(outcome.reasons.map((item) => item.code).join());
	return outcome.value;
}

const codes = <T>(outcome: Outcome<T>) =>
	outcome.ok ? [] : outcome.reasons.map((item) => item.code);

it("runs a failed verification again on the same revision and keeps the first result", async () => {
	const h = harness();
	const prior = await h.failed();
	const id = value(await h.rerun(prior));
	expect(id).not.toBe(prior);
	expect((await h.engine().get(id))?.verdict).toBe(
		VerificationVerdict.UNSPECIFIED,
	);
	await h.finish();
	expect((await h.engine().get(id))?.verdict).toBe(VerificationVerdict.PASS);
	expect((await h.engine().get(prior))?.verdict).toBe(VerificationVerdict.FAIL);
	const state = foldVerification(h.store.events(CD_STREAMS.verification(id)));
	expect(state?.deployment).toEqual(DEPLOYMENT);
	expect(state?.rerun).toEqual({
		rerunOf: prior,
		setId: "set-1",
		reason: "dependency restored",
		requestedBy: `${OPERATOR.kind}:${OPERATOR.id}`,
		decisionId: "decision-1",
	});
	expect(new Set(h.keys)).toEqual(
		new Set([`${prior}:suite:smoke`, `${id}:suite:smoke`]),
	);
	expect(await replayVerificationFromStore(h.store, id)).toMatchObject({
		matches: true,
	});
});

it("lists a Camp's verifications newest first and names who asked for a re-run", async () => {
	const h = harness();
	const prior = await h.failed();
	const engine = h.engine();
	const list = async (campId = CAMP, limit = 5) =>
		(await engine.list?.({ campId, buildId: BUILD, limit }))?.map((item) => [
			item.result.verificationId,
			item.result.verdict,
			item.rerun?.reason,
		]);
	expect(await list()).toEqual([[prior, VerificationVerdict.FAIL, undefined]]);
	const id = value(await h.rerun(prior));
	expect(await list()).toEqual([
		[id, VerificationVerdict.UNSPECIFIED, "dependency restored"],
		[prior, VerificationVerdict.FAIL, undefined],
	]);
	expect(await list(CAMP, 1)).toHaveLength(1);
	expect(await list(camp("camp-b"))).toEqual([]);
});

it("picks up a re-run in an engine that was already ticking", async () => {
	const h = harness();
	const prior = await h.failed();
	const engine = h.engine();
	await engine.tick(h.ctx);
	const id = value(await h.rerun(prior));
	h.time.advance(10 * MINUTE);
	const results = await engine.tick(h.ctx);
	expect(results.map((item) => item.verificationId)).toEqual([id]);
});

it("binds a re-run of an unbound verification to the current Set, and chains re-runs", async () => {
	const h = harness();
	const prior = await h.failed(false);
	const first = value(await h.rerun(prior));
	await h.finish();
	expect((await h.engine().get(first))?.verdict).toBe(VerificationVerdict.PASS);
	const second = value(await h.rerun(first));
	expect(second).not.toBe(first);
	h.live.setId = h.live.observedSetId = "set-2";
	expect(codes(await h.rerun(first, "again", "key-2"))).toEqual([
		"verification-revision-superseded",
	]);
});

it("returns the same re-run for a repeated key and refuses a changed reason", async () => {
	const h = harness();
	const prior = await h.failed();
	const id = value(await h.rerun(prior));
	const before = h.count();
	expect(value(await h.rerun(prior))).toBe(id);
	expect(codes(await h.rerun(prior, "another reason"))).toEqual([
		"verification-idempotency-mismatch",
	]);
	expect(h.count()).toBe(before);
	const [a, b] = await Promise.all([
		h.rerun(prior, "race", "key-2"),
		h.rerun(prior, "race", "key-2"),
	]);
	expect(value(a)).toBe(value(b));
	expect(h.count()).toBe(before + 1);
	const mixed = await Promise.all([
		h.rerun(prior, "one reason", "key-3"),
		h.rerun(prior, "another reason", "key-3"),
	]);
	expect(mixed.flatMap(codes)).toEqual(["verification-idempotency-mismatch"]);
	expect(h.count()).toBe(before + 2);
});

it.each<[string, (h: Harness) => void, string]>([
	[
		"another Set",
		(h) => {
			h.live.setId = "set-2";
		},
		"verification-revision-superseded",
	],
	[
		"another build",
		(h) => {
			h.live.buildId = "other" as BuildId;
		},
		"verification-revision-superseded",
	],
	[
		"a teardown",
		(h) => {
			h.live.origin = SetOrigin.TEARDOWN;
		},
		"verification-revision-superseded",
	],
	[
		"a stale observation",
		(h) => {
			h.live.observedSetId = "set-0";
		},
		"verification-revision-unobserved",
	],
	[
		"a blocked Camp",
		(h) => {
			h.live.status = ReconcileStatus.BLOCKED;
		},
		"verification-revision-unobserved",
	],
	[
		"an unsupported suite",
		(h) => {
			h.live.supported = false;
		},
		"verification-suite-unsupported",
	],
])("refuses a re-run without writing: %s", async (_name, change, code) => {
	const h = harness();
	const prior = await h.failed();
	change(h);
	const before = h.count();
	expect(codes(await h.rerun(prior))).toEqual([code]);
	expect(h.count()).toBe(before);
});

it("refuses unauthorized, proposal-only, foreign, unknown and malformed commands without writing", async () => {
	const h = harness();
	const prior = await h.failed();
	const active = await h.start();
	const before = h.count();
	const agent = context(h.time.now, AGENT);
	const foreign = { ...h.ctx, tenant: "other" };
	const stop = (verificationId: VerificationId, ctx = h.ctx, reason = "why") =>
		h.commands.stop({ verificationId, reason }, ctx);

	expect(codes(await h.rerun(active))).toEqual(["verification-still-running"]);
	expect(codes(await stop(prior))).toEqual(["verification-already-finished"]);
	expect(codes(await h.rerun(prior, "why", "k", agent))).toEqual([
		"verification-proposal-only",
	]);
	expect(codes(await stop(active, agent))).toEqual([
		"verification-proposal-only",
	]);
	h.asked.length = 0;
	expect(codes(await h.rerun(prior, "why", "k", foreign))).toEqual([
		"verification-unknown",
	]);
	expect(codes(await stop(active, foreign))).toEqual(["verification-unknown"]);
	expect(codes(await h.rerun(UNKNOWN))).toEqual(["verification-unknown"]);
	expect(codes(await stop(UNKNOWN))).toEqual(["verification-unknown"]);
	for (const [reason, key] of [
		["", "k"],
		[" ", "k"],
		["why", ""],
	] as const)
		expect(codes(await h.rerun(prior, reason, key))).toEqual([
			"verification-request-invalid",
		]);
	expect(codes(await stop(active, h.ctx, ""))).toEqual([
		"verification-request-invalid",
	]);
	expect(h.asked).toEqual([]);
	h.live.deny = true;
	expect((await h.rerun(prior)).ok).toBe(false);
	expect((await stop(active)).ok).toBe(false);
	expect(h.asked).toEqual(["verification.rerun", "verification.stop"]);
	expect(h.count()).toBe(before);
});

it("stops an active run for good, across restarts, and allows a re-run after it", async () => {
	const h = harness();
	const engine = h.engine();
	const id = await h.start();
	await engine.tick(h.ctx);
	const stop = () =>
		h.commands.stop({ verificationId: id, reason: "bad probe" }, h.ctx);
	const result = value(await stop());
	expect(result.verdict).toBe(VerificationVerdict.INCONCLUSIVE);
	expect(result.reasons.map((item) => item.code)).toEqual([
		"verification-stopped",
	]);
	const events = h.store.events(CD_STREAMS.verification(id));
	expect(events.map((event) => event.type)).toEqual([
		CD_EVENTS.VerificationStarted,
		CD_EVENTS.VerificationStopped,
		CD_EVENTS.VerificationCompleted,
	]);
	expect(foldVerification(events)?.stopped).toMatchObject({
		cause: VerificationStopCause.REQUESTED,
		reason: "bad probe",
		requestedBy: `${OPERATOR.kind}:${OPERATOR.id}`,
		decisionId: "decision-1",
	});
	expect(value(await stop())).toEqual(result);
	h.time.advance(10 * MINUTE);
	expect(await engine.tick(h.ctx)).toEqual([]);
	expect(await h.engine().tick(h.ctx)).toEqual([]);
	expect(h.keys).toEqual([]);
	expect(events).toHaveLength(3);
	expect(await replayVerificationFromStore(h.store, id)).toMatchObject({
		recorded: VerificationVerdict.INCONCLUSIVE,
		matches: true,
	});
	const again = value(await h.rerun(id));
	await h.finish();
	expect((await h.engine().get(again))?.verdict).toBe(VerificationVerdict.PASS);
});

it("starts a new verification instead of reusing one stopped elsewhere", async () => {
	const h = harness();
	const engine = h.engine();
	const input = {
		spec: thresholdSpec(),
		campId: CAMP,
		buildId: BUILD,
		cohortAware: false,
	};
	const id = await engine.start(input, h.ctx);
	expect(await engine.start(input, h.ctx)).toBe(id);
	value(await h.commands.stop({ verificationId: id, reason: "why" }, h.ctx));
	h.time.advance(1);
	expect(await engine.start(input, h.ctx)).not.toBe(id);
});

it("retries a stop that races with recorded evidence, and rethrows a store failure", async () => {
	const h = harness();
	const id = await h.start();
	const append = h.store.append.bind(h.store);
	let raced = false;
	h.store.append = async (streamId, events, opts) => {
		if (!raced) {
			raced = true;
			await append(
				streamId,
				[{ type: CD_EVENTS.RolloutEvidenceObserved, data: {} }],
				opts,
			);
		}
		return append(streamId, events, opts);
	};
	value(await h.commands.stop({ verificationId: id, reason: "why" }, h.ctx));
	expect(h.store.events(CD_STREAMS.verification(id))).toHaveLength(4);

	h.time.advance(1);
	const other = await h.start();
	h.store.append = async () => {
		throw new Error("disk full");
	};
	await expect(
		h.commands.stop({ verificationId: other, reason: "why" }, h.ctx),
	).rejects.toThrow("disk full");
});

it("keeps a verification stopped while its suite was running", async () => {
	const h = harness();
	const id = await h.start();
	h.time.advance(10 * MINUTE);
	const append = h.store.append.bind(h.store);
	h.store.append = async (streamId, events, opts) => {
		h.store.append = append;
		value(await h.commands.stop({ verificationId: id, reason: "why" }, h.ctx));
		return append(streamId, events, opts);
	};
	const engine = h.engine();
	expect(await engine.tick(h.ctx)).toEqual([]);
	expect(await engine.tick(h.ctx)).toEqual([]);
	expect((await engine.get(id))?.verdict).toBe(
		VerificationVerdict.INCONCLUSIVE,
	);
});

it("ends a re-run without a pass when its revision is superseded or no longer observed", async () => {
	for (const [change, cause] of [
		[
			(h: Harness) => {
				h.live.setId = h.live.observedSetId = "set-2";
			},
			VerificationStopCause.SUPERSEDED,
		],
		[
			(h: Harness) => {
				h.live.status = ReconcileStatus.CONVERGING;
			},
			VerificationStopCause.UNOBSERVED,
		],
	] as const) {
		const h = harness();
		const id = value(await h.rerun(await h.failed()));
		change(h);
		await h.finish();
		const state = foldVerification(h.store.events(CD_STREAMS.verification(id)));
		expect(state?.stopped?.cause).toBe(cause);
		expect(state?.stopped?.requestedBy).toBe("");
		expect(state?.result?.verdict).toBe(VerificationVerdict.INCONCLUSIVE);
		expect(await replayVerificationFromStore(h.store, id)).toMatchObject({
			matches: true,
		});
	}
});

it("does not pass a re-run on missing telemetry", async () => {
	const h = harness();
	const id = value(await h.rerun(await h.failed()));
	h.live.values = [];
	await h.finish();
	expect((await h.engine().get(id))?.verdict).toBe(VerificationVerdict.FAIL);
});

it("keeps a running verification after a failed read", async () => {
	const h = harness();
	const engine = h.engine();
	const id = await engine.start(
		{
			spec: thresholdSpec(),
			campId: CAMP,
			buildId: BUILD,
			cohortAware: false,
		},
		h.ctx,
	);
	h.time.advance(10 * MINUTE);
	const read = h.store.read.bind(h.store);
	h.store.read = () => {
		throw new Error("unavailable");
	};
	expect(await engine.tick(h.ctx)).toEqual([]);
	h.store.read = read;
	expect((await engine.tick(h.ctx)).map((item) => item.verificationId)).toEqual(
		[id],
	);
});
