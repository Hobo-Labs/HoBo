import { create, toJson } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import {
	BuildRecordSchema,
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { parseDigest, sha256Digest } from "../../src/artifacts/digest.js";
import { canonicalJson } from "../../src/builds/canonical.js";
import { buildIdentity } from "../../src/builds/manifest.js";
import { releaseId } from "../../src/builds/release.js";
import {
	createReviewedDelivery,
	type DeliveryDestination,
	type DeliveryHost,
	type DeliveryInput,
	type ReviewedDeliveryPorts,
	validateDeliveryGraph,
} from "../../src/compose/index.js";
import { CD_EVENTS, CD_STREAMS, CD_SUBSCRIPTIONS } from "../../src/events.js";
import type { CdContext, Digest } from "../../src/ports.js";
import { createCampExecution } from "../../src/promotion/camp-execution.js";
import { promotionIdFor } from "../../src/promotion/ids.js";
import {
	createPlanGeneration,
	planIdentity,
} from "../../src/promotion/release-plan.js";
import { releaseRolloutStream } from "../../src/rollout/release-controller.js";
import {
	parseReleaseActionRequest,
	RecoveryRefused,
	type ReleaseActionIntent,
} from "../../src/service/index.js";
import { encodeSet } from "../../src/sets/codec.js";
import { artifact, manifest } from "../builds/builders.js";
import { digestOf } from "../builds/fakes.js";
import { createClock, createJournal, T0 } from "../journal.js";
import { resolvedFor, setFor } from "../reconcile/fakes.js";
import { fakeFacade } from "../service/fakes.js";

const tenant = "north";
const app = "store";
const expiresAt = T0 + 3600000;
const sourceEvidence = digestOf("adopted");
const release = create(ReleaseRecordSchema, {
	v: 1,
	app,
	version: "1.0.0",
	members: [
		{
			key: "web",
			type: "static",
			os: "portable",
			arch: "universal",
			entry: "index.html",
			subject: { case: "content", value: digestOf("artifact") },
		},
	],
});
const id = releaseId(release);
const bundle = manifest({
	bindle: app,
	artifacts: [artifact("bundle", "artifact")],
	provenance: [],
});
const { buildId, alias } = buildIdentity(bundle);
const record = create(ReleaseRecordedRecordSchema, {
	release,
	releaseId: id,
	recordedBy: "producer",
	recordedAt: new Date(T0).toISOString(),
	bindings: [
		{
			key: "web",
			buildId,
			evidenceRefs: [sourceEvidence],
		},
	],
});

function input(): DeliveryInput {
	return {
		tenant,
		releaseId: id,
		memberKey: "web",
		stepId: "deploy",
		os: "portable",
		arch: "universal",
		target: {
			app,
			campId: "west",
			provider: "existing-host",
			account: "owner",
			project: "web",
			resourceId: "site",
			environment: "production",
		},
		revision: "next",
		predecessorId: "previous",
		stateVersion: "v1",
		capabilityRevision: "2",
		credentialRef: "host/site",
		sourceEvidence,
		approvalScope: "deploy",
		mediaType: "application/zip",
		runtime: "browser",
		policyDigest: digestOf("policy"),
		secretVersion: digestOf("version"),
		healthSource: "probe",
		generation: 0,
		observedAt: T0,
		expiresAt,
		ceilingMinor: 5,
		currency: "USD",
		costMinor: 3,
		quote: { currency: "USD", costMinor: 3, reservedMinor: 3, expiresAt },
		windowOpen: true,
		rollbackHeld: true,
		dependencies: [
			{
				dependency: "api",
				currentSchema: 1,
				proposedSchema: 1,
				compatibilityClosed: false,
				oldestActiveClient: "1.0",
				proposedClient: "1.0",
				supportedClients: { min: "1.0", max: "1.1" },
				migration: "none",
				recoverySchema: { min: 1, max: 1 },
			},
		],
	};
}

type FixtureState = {
	row: DeliveryInput;
	eligible: boolean;
	revoked: boolean;
	restore?: DeliveryDestination["hostedRestore"];
	restoreSet?: string;
	refused?: RecoveryRefused;
};
function fixture(mode: "host" | "web" | "yard" = "host") {
	const web = mode === "web";
	const remote = mode === "yard";
	const clock = createClock();
	const store = createJournal(clock, "reconcile");
	const user = (id: string): CdContext => ({
		tenant,
		now: clock.now,
		principal: { id, kind: "user" },
	});
	const ctx = user("executor");
	const state: FixtureState = { row: input(), eligible: true, revoked: false };
	if (remote)
		state.row = {
			...state.row,
			target: { ...state.row.target, provider: "yard" },
			predecessorId: "none",
		};
	let applied: { setId: string } | undefined;
	const receipts = new Map<
		Digest,
		NonNullable<
			Awaited<ReturnType<NonNullable<ReviewedDeliveryPorts["hostedReceipt"]>>>
		>
	>();

	const writes: Digest[] = [];
	const reconciled: Digest[] = [];
	const options: ReviewedDeliveryPorts = {
		tenant,
		initial: [state.row],
		read: async () => [state.row],
		hostedReceipt: async (key) => receipts.get(key),
		destination: () => ({
			configDigest: digestOf("configuration"),
			...(remote ? { yard: {} } : { hosted: {} }),
			type: "static",
			subject: "content",
			operation:
				state.restore || state.restoreSet
					? "restore"
					: web
						? "publish"
						: "deploy",
			...(state.restore && { hostedRestore: state.restore }),
		}),
		...(remote && {
			yard: {
				async review(input) {
					if (state.refused) throw state.refused;
					return {
						campId: input.target.campId,
						buildId,
						configDigest: digestOf("machine"),
						restore: state.restoreSet,
					};
				},
				head: async () => applied,
				provider: ({ campId }) => ({
					idempotent: true,
					observe: async () => ({ status: "unknown" }),
					async send(op, c) {
						const set = setFor(
							campId,
							resolvedFor(campId, [{ name: "application" }]),
							1,
						);
						set.tenant = tenant;
						set.buildId = buildId;
						await store.append(
							CD_STREAMS.campSpec(campId),
							[{ type: CD_EVENTS.SetCreated, data: encodeSet(set) }],
							{ tenant, actor: c.principal, expectedSeq: 0 },
						);
						applied = set;
						writes.push(op.operationId);
						return digestOf("receipt");
					},
					async reconcile(op) {
						reconciled.push(op.operationId);
						return "pending";
					},
				}),
			},
		}),
		verify: async (row) => {
			if (row.sourceEvidence !== sourceEvidence)
				throw new Error("Unknown source");
		},
		validate(input, _provider, step) {
			if (input.memberKey !== step.memberKey) throw new Error("Wrong member");
		},
		verifyNormalized: async () => false,
		granted: async (owner, application, actor, role) =>
			owner === tenant &&
			application === app &&
			(role === "proposal-agent"
				? actor.id === "producer"
				: role === "approver"
					? actor.id === "reviewer" && !state.revoked
					: role === "incident-operator"
						? actor.id === "incident"
						: role === "executor" && actor.id === "executor"),
	};
	let delivery = createReviewedDelivery(options);
	const host: DeliveryHost = {
		ctx,
		store,
		cd: {
			scope: { base: { tenant, store, now: clock.now } },
			desired: fakeFacade().desired,
			authorizer: {
				async authorize() {
					return {
						ok: true,
						value: { decisionId: "host-policy", proposalOnly: false },
					};
				},
			},
			releases: {
				get: async () => record,
				list: async () => [record],
				isEligible: async () => state.eligible,
			},
		},
		hostedRelease: () => ({
			provider: () => ({
				idempotent: true,
				observe: async () => ({ status: "unknown" }),
				async send(op, c) {
					const { reference } = await delivery.current(c);
					const request = {
						...reference,
						action:
							reference.operation === "restore"
								? ("recover" as const)
								: ("execute" as const),
					};
					await expect(
						delivery.authorizeProvider(
							request,
							{ ...op, fence: op.fence + 1n },
							c,
						),
					).rejects.toThrow();
					await expect(
						delivery.authorizeProvider(
							request,
							{ ...op, requestDigest: digestOf("other") },
							c,
						),
					).rejects.toThrow();
					const decision = await delivery.authorizeProvider(request, op, c);
					if (!decision.allowed) throw new Error(decision.reason);
					writes.push(op.operationId);
					if (!web) return digestOf("receipt");
					const receipt = {
						operationId: op.operationId,
						requestDigest: op.requestDigest,
						targetId: reference.targetId,
						provider: state.row.target.provider,
						memberKey: state.row.memberKey,
						plannedId: digestOf("artifact"),
						remoteReceipt: state.row.revision,
						observedVersion: state.row.revision,
					};
					receipts.set(op.operationId, receipt);
					return sha256Digest(new TextEncoder().encode(canonicalJson(receipt)));
				},
			}),
			observe: async (step) =>
				web
					? [0, 1, 2].map((i) => {
							const windowStart = clock.now() - 90000 + 30000 * i;
							return {
								tenant,
								stepId: step.stepId,
								targetId: step.targetId,
								revision: state.row.revision,
								source: state.row.healthSource,
								unit: "requests",
								evidence: "serving",
								windowStart,
								windowEnd: windowStart + 30000,
								observedAt: windowStart + 30000,
								numerator: state.row.generation === 1 ? 0 : 3,
								denominator: 3,
							};
						})
					: [],
		}),
	};
	const actions = delivery.bind(host);
	async function command(
		verb: "propose" | "approve" | "execute" | "recover",
	): Promise<ReleaseActionIntent> {
		const { plan, step } = await delivery.current(ctx);
		const request = parseReleaseActionRequest({
			v: 1,
			verb,
			app,
			subjectId: id,
			reason: "review release",
			idempotencyKey: verb,
			expectedVersion: verb === "propose" ? 0 : verb === "approve" ? 1 : 2,
			params:
				verb === "propose"
					? { targetId: step.targetId }
					: { planDigest: plan.planDigest },
		});
		if (!request) throw new Error("Missing command");
		const subject = await actions.current(request, ctx);
		if (!subject) throw new Error("Missing subject");
		return {
			subject,
			request,
			operationId: digestOf(verb),
			requestDigest: planIdentity(request),
		};
	}
	async function approve() {
		for (const verb of ["propose", "approve"] as const) {
			const result = await actions.decisions.review(
				await command(verb),
				user(verb === "propose" ? "producer" : "reviewer"),
			);
			expect(result).toMatchObject({ ok: true });
		}
		return command(state.restore ? "recover" : "execute");
	}
	async function enable(targetId: Digest) {
		const authority = user("admin");
		if (remote) {
			const build = create(BuildRecordSchema, {
				manifest: bundle,
				buildId,
				alias,
			});
			await store.append(
				CD_STREAMS.build(buildId),
				[
					{
						type: CD_EVENTS.BuildRecorded,
						data: toJson(BuildRecordSchema, build),
					},
				],
				{ tenant, actor: authority.principal, expectedSeq: 0 },
			);
		}
		const cohort = {
			tenant,
			app,
			targetId,
			capability: (await delivery.current(ctx)).step.operation,
		};
		const gate = {
			administrator: "admin",
			version: 0,
			generation: 1,
			approvedAt: clock.now(),
			expiresAt,
			credentialsReady: true,
			allowed: true,
			approvals: digestOf("approvals"),
			retention: digestOf("retention"),
			recovery: digestOf("recovery"),
			expectedRevision: state.row.predecessorId,
			observedRevision: state.row.predecessorId,
			writers: [{ version: 2, drained: false }],
			legacyDigest: planIdentity({
				camps: [],
				build: remote
					? [
							{
								id: buildId,
								alias,
								status: "bound",
								yanked: false,
								retired: false,
								releaseId: id,
								evidenceDigest: sourceEvidence,
							},
						]
					: [],
				holds: [],
			}),
		};
		state.row = { ...state.row, gate };
		const compared = await delivery.cutover.administer(
			{ cohort, action: "compare", version: 0 },
			authority,
		);
		if (
			!compared.ok ||
			!("canEnable" in compared.value) ||
			!compared.value.canEnable ||
			!compared.value.comparison
		)
			throw new Error("Writer cannot be enabled");
		const { comparison } = compared.value;
		for (const mode of ["shadow", "enabled"] as const) {
			const approval = digestOf(mode);
			const version = mode === "shadow" ? 0 : 1;
			state.row = {
				...state.row,
				gate: {
					...gate,
					version,
					change: {
						mode,
						approval,
						comparison,
						approvedAt: clock.now(),
						expiresAt,
						proposer: digestOf("a"),
						approver: digestOf("b"),
					},
				},
			};
			const changed = await delivery.cutover.administer(
				{
					cohort,
					approval,
					version,
					comparison,
					action: version ? "enable" : "shadow",
				},
				authority,
			);
			expect(changed).toMatchObject({ ok: true });
		}
		state.row = { ...state.row, gate: { ...gate, version: 2 } };
	}
	return {
		actions,
		command,
		receipts,
		clock,
		approve,
		delivery,
		state,
		host,
		ctx,
		enable,
		writes,
		reconciled,
		store,
		restart() {
			delivery = createReviewedDelivery(options);
			return delivery.bind(host);
		},
	};
}

describe("reviewed delivery through SDK composition", () => {
	it("keeps an applied Yard pending while its Camp is leased and resumes without a second write", async () => {
		const { actions, approve, ctx, enable, delivery, store, restart, writes } =
			fixture("yard");
		const { step, operationId } = await delivery.current(ctx);
		const intent = { ...(await approve()), operationId };
		await enable(step.targetId);
		const { campId } = step.target;
		const camp = {
			subscriptionId: CD_SUBSCRIPTIONS.camp(campId),
			partitionId: campId,
			holderId: "device/agent",
		};
		const first = await store.claimSubscription?.(camp);
		if (!first) throw new Error("Missing initial lease");
		expect(await actions.controller.dispatch(intent, ctx)).toMatchObject({
			ok: false,
		});
		expect(writes).toHaveLength(0);
		await store.releaseSubscription?.({
			...camp,
			fenceToken: first.fenceToken,
		});
		const pending = { ok: true, pending: true };
		expect(await actions.controller.dispatch(intent, ctx)).toMatchObject(
			pending,
		);
		const held = await store.claimSubscription?.(camp);
		if (!held) throw new Error("Missing machine lease");
		const { controller } = restart();
		expect(await controller.dispatch(intent, ctx)).toMatchObject(pending);
		await store.releaseSubscription?.({ ...camp, fenceToken: held.fenceToken });
		expect(await controller.dispatch(intent, ctx)).toMatchObject(pending);
		expect(writes).toEqual([operationId]);
	});

	it("authorizes only a pending, applied Yard assignment and audits the recheck without advancing it", async () => {
		const {
			actions,
			approve,
			delivery,
			state,
			ctx,
			enable,
			writes,
			store,
			restart,
			clock,
		} = fixture("yard");
		const { plan, step, operationId } = await delivery.current(ctx);
		const intent = { ...(await approve()), operationId };
		await enable(step.targetId);
		const release = parseDigest(id);
		if (!release) throw new Error("Missing release");
		const scope = {
			tenant,
			releaseId: release,
			reconcilerId: "device",
			campId: step.target.campId,
			setId: "set_west00000001",
			buildId,
			keyThumbprint: digestOf("key"),
			path: "index.html",
			size: 1,
			digest: digestOf("artifact"),
			offset: 0,
			length: 1,
		};
		expect(await actions.authorizeContent(intent, scope, ctx)).toBeUndefined();
		expect(await actions.controller.dispatch(intent, ctx)).toMatchObject({
			ok: true,
			pending: true,
		});
		const { authorizeContent } = restart();
		clock.advance(1);
		const auditAt = store.log.length;
		const grant = await authorizeContent(intent, scope, ctx);
		expect(grant).toEqual({
			memberKey: "web",
			operationId,
			targetId: step.targetId,
			planDigest: plan.planDigest,
			expiresAt,
			decision: {
				allowed: true,
				reason: "AUTHORIZED",
				decisionId: expect.any(String),
			},
		});
		expect(store.log.slice(auditAt).map(({ event }) => event.type)).toEqual([
			"release.AuthorizationDecided",
		]);
		for (const change of [
			{ tenant: "south" },
			{ campId: "east" },
			{ setId: "set_previous" },
			{ buildId: digestOf("prior") },
			{ releaseId: digestOf("foreign") },
		])
			expect(
				await authorizeContent(intent, { ...scope, ...change }, ctx),
			).toBeUndefined();
		state.revoked = true;
		expect(await authorizeContent(intent, scope, ctx)).toBeUndefined();
		state.revoked = false;
		await store.append(
			releaseRolloutStream(plan),
			[
				{
					type: "release.ControlChanged",
					data: { planDigest: plan.planDigest, paused: true },
				},
			],
			{ tenant, actor: ctx.principal, expectedSeq: 1 },
		);
		expect(await authorizeContent(intent, scope, ctx)).toBeUndefined();
		await store.append(
			releaseRolloutStream(plan),
			[
				{
					type: "release.ControlChanged",
					data: { planDigest: plan.planDigest, paused: false },
				},
				{
					type: "release.StepObserved",
					data: {
						planDigest: plan.planDigest,
						stepId: step.stepId,
						status: "HEALTH_BREACH",
						startedAt: T0,
					},
				},
			],
			{ tenant, actor: ctx.principal, expectedSeq: 2 },
		);
		expect(await authorizeContent(intent, scope, ctx)).toBeUndefined();
		expect(writes).toEqual([operationId]);
	});
	it.each([
		["no step was recorded", "yard", [], false, true],
		["a Yard step never held its Camp", "yard", ["Intent"], false, true],
		["a Yard step held its Camp", "yard", ["Intent"], true, false],
		["a Yard step has a result", "yard", ["Intent", "Uncertain"], false, false],
		["a hosted step was recorded", "host", ["Intent"], false, false],
	] as const)(
		"reports whether a plan was never sent when %s",
		async (_case, mode, facts, claimed, expected) => {
			const { actions, delivery, ctx, store } = fixture(mode);
			const { plan, step, operationId } = await delivery.current(ctx);
			const scope = { tenant, actor: ctx.principal, expectedSeq: 0 };
			if (facts.length)
				await store.append(
					`cd-operation-${operationId}`,
					facts.map((fact) => ({
						type: `release.Operation${fact}`,
						data: { operationId },
					})),
					scope,
				);
			if (claimed)
				await createCampExecution({ store, tenant, now: ctx.now }).acquire(
					{
						campId: step.target.campId,
						operation: `promotion:${promotionIdFor(tenant, plan.planDigest)}`,
					},
					ctx,
				);

			expect(await actions.controller.unsent?.(plan.planDigest, ctx)).toBe(
				expected,
			);
			expect(await actions.controller.unsent?.(digestOf("other"), ctx)).toBe(
				false,
			);
		},
	);
	it.each(["before", "after"])(
		"refuses a paused run that wakes %s its step was recorded, once its plan was found never sent",
		async (moment) => {
			const { actions, approve, ctx, enable, delivery, store, ...f } =
				fixture("yard");
			const { plan, step, operationId } = await delivery.current(ctx);
			await enable(step.targetId);
			const intent = { ...(await approve()), operationId };
			const paused = Promise.withResolvers<void>();
			const woken = Promise.withResolvers<void>();
			const append = store.append.bind(store);
			vi.spyOn(store, "append").mockImplementation(
				async (stream, events, options) => {
					const own = events[0]?.type === "release.OperationIntent";
					const pause = async () => {
						paused.resolve();
						await woken.promise;
					};
					if (own && moment === "before") await pause();
					const result = await append(stream, events, options);
					if (own && moment === "after") await pause();
					return result;
				},
			);
			const old = actions.controller.dispatch(intent, ctx);
			await paused.promise;
			const { controller } = f.restart();
			expect(await controller.unsent?.(plan.planDigest, ctx)).toBe(false);

			f.clock.advance(60001);
			expect(await controller.unsent?.(plan.planDigest, ctx)).toBe(true);
			woken.resolve();

			expect(await old).toMatchObject({ ok: false });
			expect(f.writes).toEqual([]);
		},
	);
	it("never drives a promotion for a paused run that wakes to record its step as accepted", async () => {
		const { actions, approve, ctx, enable, delivery, store, ...f } =
			fixture("yard");
		const { plan, step, operationId } = await delivery.current(ctx);
		await enable(step.targetId);
		const intent = { ...(await approve()), operationId };
		const paused = Promise.withResolvers<void>();
		const woken = Promise.withResolvers<void>();
		const append = store.append.bind(store);
		vi.spyOn(store, "append").mockImplementation(
			async (stream, events, options) => {
				if (events[0]?.type === "release.OperationAccepted") {
					paused.resolve();
					await woken.promise;
				}
				return append(stream, events, options);
			},
		);
		const old = actions.controller.dispatch(intent, ctx);
		await paused.promise;
		f.clock.advance(60001);
		expect(await f.restart().controller.unsent?.(plan.planDigest, ctx)).toBe(
			true,
		);
		woken.resolve();

		expect(await old).toMatchObject({ ok: false });
		expect(f.reconciled).toEqual([]);
	});
	it("does not call a recorded restore unsent, because sending it changes the Camp", async () => {
		const { actions, delivery, ctx, store, state } = fixture("yard");
		state.restoreSet = "set_west00000001";
		const { plan, operationId } = await delivery.current(ctx);
		const { unsent } = actions.controller;
		expect(await unsent?.(plan.planDigest, ctx)).toBe(true);

		await store.append(
			`cd-operation-${operationId}`,
			[{ type: "release.OperationIntent", data: { operationId } }],
			{ tenant, actor: ctx.principal, expectedSeq: 0 },
		);

		expect(await unsent?.(plan.planDigest, ctx)).toBe(false);
	});
	it("tells only the reviewed subject that its recovery is refused", async () => {
		const { actions, approve, ctx, state } = fixture("yard");
		const { request } = await approve();
		state.refused = new RecoveryRefused({ app, subjectId: id }, "safe");
		await expect(actions.current(request, ctx)).rejects.toBe(state.refused);
		expect(
			await actions.current({ ...request, app: "other" }, ctx),
		).toBeUndefined();
	});

	it("refuses a Yard plan as stale once another operation changed the Set it was reviewed against", async () => {
		const { actions, approve, ctx, host } = fixture("yard");
		const current = vi.spyOn(host.cd.desired, "current");
		current.mockResolvedValue(undefined);
		const { request, subject } = await approve();
		expect(await actions.authorize(request, subject, ctx)).toMatchObject({
			allowed: true,
		});

		current.mockResolvedValue(
			setFor("west", resolvedFor("west", [{ name: "application" }]), 1),
		);

		expect(await actions.authorize(request, subject, ctx)).toEqual({
			allowed: false,
			reason: "STALE_PLAN",
		});
	});

	it("restores the last healthy hosted assignment only with current receipts and incident authority", async () => {
		const {
			actions,
			approve,
			command,
			ctx,
			clock,
			delivery,
			enable,
			receipts,
			restart,
			state,
			writes,
		} = fixture("web");
		async function publish(
			revision: string,
			predecessorId: string,
			generation: number,
		) {
			state.row = {
				...state.row,
				revision,
				predecessorId,
				generation,
				stateVersion: predecessorId,
			};
			const intent = await approve();
			const node = await delivery.current(ctx);
			if (!generation) await enable(node.step.targetId);
			expect(
				(
					await delivery.details(
						{
							app,
							releaseId: id,
							planId: node.plan.planDigest,
							operationId: undefined,
						},
						ctx,
					)
				)?.nextActions,
			).toEqual(["execute"]);
			const controller = actions.controller;
			expect(await controller.dispatch(intent, ctx)).toMatchObject({
				ok: true,
				pending: true,
			});
			clock.advance(90000);
			expect(await controller.dispatch(intent, ctx)).toMatchObject(
				generation === 1
					? { ok: false, reasons: [{ code: "INSUFFICIENT_EVIDENCE" }] }
					: { ok: true, pending: false },
			);
			return node.operationId;
		}
		const priorOperationId = await publish("first", "previous", 0);
		const currentOperationId = await publish("second", "first", 1);
		state.row = {
			...input(),
			revision: "first",
			predecessorId: "second",
			stateVersion: "second",
			generation: 2,
		};
		state.restore = {
			priorOperationId: currentOperationId,
			currentOperationId: priorOperationId,
		};
		await expect(delivery.current(ctx)).rejects.toThrow();
		state.restore = { priorOperationId, currentOperationId };
		const recovery = await delivery.current(ctx);
		expect(recovery.step.evidenceDigests).toEqual(
			expect.arrayContaining([priorOperationId, currentOperationId]),
		);
		const intent = await approve();
		await enable(recovery.step.targetId);
		const next = async (reader: CdContext) =>
			(
				await delivery.details(
					{
						app,
						releaseId: id,
						planId: recovery.plan.planDigest,
						operationId: undefined,
					},
					reader,
				)
			)?.nextActions;
		const incident = {
			...ctx,
			principal: { ...ctx.principal, id: "incident" },
		};
		expect(
			await actions.controller.admit(await command("execute"), ctx),
		).toMatchObject({ ok: false });
		expect(await actions.controller.admit(intent, ctx)).toMatchObject({
			ok: false,
		});
		expect(await next(ctx)).toEqual([]);
		expect(await next(incident)).toEqual(["recover"]);
		expect(await actions.controller.admit(intent, incident)).toMatchObject({
			ok: true,
		});
		expect(await next(incident)).toEqual([]);
		const saved = receipts.get(priorOperationId);
		if (!saved) throw Error("missing healthy receipt");
		receipts.set(priorOperationId, { ...saved, remoteReceipt: "other" });
		await expect(delivery.current(incident)).rejects.toThrow();
		expect(writes).toEqual([priorOperationId, currentOperationId]);
		receipts.set(priorOperationId, saved);
		const worker = restart().controller;
		expect(await worker.dispatch(intent, incident)).toMatchObject({
			ok: true,
			pending: true,
		});
		clock.advance(90000);
		expect(await worker.dispatch(intent, incident)).toMatchObject({
			ok: true,
			pending: false,
		});
		expect(writes).toEqual([
			priorOperationId,
			currentOperationId,
			recovery.operationId,
		]);
		state.row = {
			...input(),
			generation: 3,
			revision: "second",
			predecessorId: "first",
			stateVersion: "first",
		};
		state.restore = {
			priorOperationId: currentOperationId,
			currentOperationId: recovery.operationId,
		};
		await expect(delivery.current(ctx)).rejects.toThrow();
	});
	it("offers execution to the executor alone and withholds it while the change window is closed", async () => {
		const { approve, ctx, delivery, state } = fixture();
		await approve();
		const read = async (principal = ctx.principal) => {
			const { plan } = await delivery.current(ctx);
			return delivery.details(
				{
					app,
					releaseId: id,
					planId: plan.planDigest,
					operationId: undefined,
				},
				{ ...ctx, principal },
			);
		};
		expect(await read({ kind: "agent", id: "producer" })).toMatchObject({
			nextActions: [],
		});
		expect(await read()).toMatchObject({
			closedWindow: { stepIds: [] },
			nextActions: ["execute"],
		});
		state.row = { ...state.row, windowOpen: false };
		expect(await read()).toMatchObject({
			closedWindow: { stepIds: ["deploy"] },
			nextActions: [],
		});
	});
	it("admits a single reviewed generation without writing and revalidates each worker tick", async () => {
		const { actions, approve, delivery, state, ctx, enable, writes, store } =
			fixture();
		const intent = await approve();
		const { plan, operationId, step } = await delivery.current(ctx);
		const controller = actions.controller;
		expect(await controller.admit(intent, ctx)).toMatchObject({ ok: false });
		await enable(step.targetId);
		const admitted = await controller.admit(intent, ctx);
		expect(admitted).toMatchObject({
			ok: true,
			value: [plan.planDigest, operationId, expect.any(String)],
		});
		expect(writes).toEqual([]);
		expect(await createPlanGeneration(store, tenant, app).accepted(plan)).toBe(
			true,
		);
		state.revoked = true;
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "REVOKED" }],
		});
		state.revoked = false;
		const current = state.row;
		state.row = { ...current, quote: { ...current.quote, reservedMinor: 6 } };
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "APPROVAL_REQUIRED" }],
		});
		expect(writes).toEqual([]);
		state.row = current;
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: true,
			pending: true,
		});
		expect(await controller.dispatch(intent, ctx)).toMatchObject({
			ok: true,
			pending: true,
		});
		expect(writes).toEqual([operationId]);
		await expect(delivery.running(step, ctx)).rejects.toThrow();
	});
	it("resumes the admitted plan after a restart but refuses a superseded generation", async () => {
		const {
			actions,
			approve,
			delivery,
			ctx,
			enable,
			restart,
			state,
			writes,
			store,
		} = fixture();
		const intent = await approve();
		const first = await delivery.current(ctx);
		await enable(first.step.targetId);
		expect(await actions.controller.admit(intent, ctx)).toMatchObject({
			ok: true,
		});
		const worker = restart().controller;
		expect(await worker.dispatch(intent, ctx)).toMatchObject({
			ok: true,
			pending: true,
		});
		const original = state.row;
		state.row = { ...original, generation: 1 };
		const next = await delivery.current(ctx);
		const generation = createPlanGeneration(store, tenant, app);
		expect(await generation.claim(next.plan, ctx)).toEqual({
			accepted: true,
			generation: 2,
		});
		state.row = original;
		expect(await generation.accepted(first.plan)).toBe(false);
		expect(await worker.dispatch(intent, ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "CONFLICT" }],
		});
		expect(writes).toEqual([first.operationId]);
	});
	it("pins credentials, host and tenant, fails closed on withdrawal and never exposes a lease outside dispatch", async () => {
		const { delivery, state, host, ctx, writes } = fixture();
		expect(() => delivery.bind(host)).toThrow();
		const { step } = await delivery.current(ctx);
		await expect(delivery.authority.lease(step, ctx)).rejects.toThrow();
		await expect(
			delivery.current({ ...ctx, tenant: "south" }),
		).rejects.toThrow();
		state.eligible = false;
		await expect(delivery.current(ctx)).rejects.toThrow();
		state.eligible = true;
		state.row = { ...state.row, credentialRef: "other" };
		await expect(delivery.current(ctx)).rejects.toThrow();
		expect(writes).toEqual([]);
	});
	it("requires a single ordered graph and refuses cross-provider credential reuse", () => {
		const first = input();
		const second = {
			...first,
			stepId: "promote",
			dependsOn: [first.stepId],
			target: { ...first.target, provider: "another-host" },
		};
		expect(() => validateDeliveryGraph(tenant, [first, second])).toThrow();
		const scoped = { ...second, credentialRef: "another-host/site" };
		expect(() => validateDeliveryGraph(tenant, [scoped, first])).toThrow();
		expect(() => validateDeliveryGraph(tenant, [first, scoped])).not.toThrow();
	});
});
