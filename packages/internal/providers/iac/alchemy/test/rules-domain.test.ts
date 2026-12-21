import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { FleetAssignment } from "../src/domain/backend-routing/FleetAssignment.aggregate.js";
import { RoutingSignal } from "../src/domain/backend-routing/RoutingSignal.aggregate.js";
import { BudgetAccount } from "../src/domain/broker/BudgetAccount.aggregate.js";
import { CdDeliveryRun } from "../src/domain/cd/CdDeliveryRun.aggregate.js";
import { CdFanout } from "../src/domain/cd/CdFanout.aggregate.js";
import { CdFreight } from "../src/domain/cd/CdFreight.aggregate.js";
import { CdPromotion } from "../src/domain/cd/CdPromotion.aggregate.js";
import { CdStage } from "../src/domain/cd/CdStage.aggregate.js";
import { JobDispatch } from "../src/domain/ci/JobDispatch.aggregate.js";
import {
	ReserveBalancedSlot,
	StationFleet,
	StationFleetState,
} from "../src/domain/ci/StationFleet.aggregate.js";
import { DispatchAccount } from "../src/domain/dispatcher/DispatchAccount.aggregate.js";
import { AuthSession } from "../src/domain/identity/AuthSession.aggregate.js";
import { AuthWorkspace } from "../src/domain/identity/AuthWorkspace.aggregate.js";
import { CurrentAuthActor } from "../src/domain/identity/CurrentActor.context.js";
import { PrincipalId } from "../src/domain/identity/ids.js";
import { TrafficRoute } from "../src/domain/stations/TrafficRoute.aggregate.js";
import { verifyDomainTrace } from "../src/test-harness/domain-rules.js";
import { stagePromotion } from "./stage-promotion.js";

it("conserves exposure across alert, expiry, retry and settlement", () => {
	const aggregateId = "budget";
	const hold = {
		_tag: "ReserveBudgetHold",
		aggregateId,
		providerId: "p",
		amountMicros: 30,
	} as const;
	const expire = { _tag: "ExpireBudgetHolds", aggregateId, nowMs: 10 } as const;
	const state = verifyDomainTrace(
		BudgetAccount.definition,
		(s, c, o) => BudgetAccount.predict(s, c, o),
		[
			{
				_tag: "ConfigureBudgetAccount",
				aggregateId,
				ceilingMicros: 100,
				alertThresholdMicros: 60,
			},
			{ ...hold, holdId: "early", expiresAtMs: 9 },
			{ ...hold, holdId: "due", expiresAtMs: 10 },
			{ ...hold, holdId: "keep", expiresAtMs: null },
			expire,
			expire,
			{
				_tag: "SettleBudgetHold",
				aggregateId,
				holdId: "keep",
				settledMicros: 24,
			},
		],
		[
			{
				_tag: "ReleaseBudgetHold",
				aggregateId,
				holdId: "keep",
				reason: "cancel",
			},
			{
				_tag: "ResolveBudgetHold",
				aggregateId,
				holdId: "keep",
				evidenceRef: "receipt",
			},
			{
				_tag: "MarkBudgetHoldUncertain",
				aggregateId,
				holdId: "keep",
				reason: "timeout",
			},
		],
	);
	expect(state).toMatchObject({
		heldMicros: 0,
		settledMicros: 24,
		alertActive: false,
	});
});

it("expires pending reservations without freeing a running slot", () => {
	const aggregateId = "runner:local";
	const reserve = {
		_tag: "ReserveDispatch",
		aggregateId,
		units: 1,
		estimatedMicros: 10,
		expiresAtMs: 50,
	} as const;
	const state = verifyDomainTrace(
		DispatchAccount.definition,
		(s, c, o) => DispatchAccount.predict(s, c, o),
		[
			{
				_tag: "ConfigureDispatchAccount",
				aggregateId,
				listUnitMicros: 10,
				freeHeadroom: 0,
				rateHeadroom: 10,
				concurrencyHeadroom: 2,
				budgetCapMicros: 100,
			},
			{ ...reserve, reservationId: "run" },
			{ ...reserve, reservationId: "wait" },
			{ _tag: "StartReservation", aggregateId, reservationId: "run" },
			{ _tag: "ExpirePendingReservations", aggregateId, nowMs: 50 },
			{
				_tag: "ConfirmReservation",
				aggregateId,
				reservationId: "run",
				settledMicros: 8,
				usageEvidenceRef: "usage:run",
			},
		],
		[
			{
				_tag: "ReleaseReservation",
				aggregateId,
				reservationId: "run",
				reason: "cancel",
			},
			{ _tag: "ClearDispatchOverrun", aggregateId, reason: "reset" },
		],
	);
	expect(state).toMatchObject({
		heldMicros: 0,
		spentMicros: 8,
		concurrencyHeadroom: 2,
	});
});

it("keeps the selected runner, slot and payer consistent on repeated completion", () => {
	const aggregateId = "station";
	const jobId = "job";
	const requirements = {
		minutes: 5,
		needsDocker: true,
		isolationRequired: false,
		publicRepository: false,
	};
	const spec = {
		tier: "local",
		role: "primary",
		runnerLabel: "linux",
		concurrency: 2,
		costPerMinuteMicros: 3,
		payer: "local",
		payerBudgetMicros: 15,
		isolated: false,
		docker: true,
		publicRepositories: false,
	} as const;
	const release = {
		_tag: "ReleaseBalancedSlot",
		aggregateId,
		slotId: "slot-1-a",
		settledMicros: 9,
	} as const;
	const station = verifyDomainTrace(
		StationFleet.definition,
		(s, c, o) => StationFleet.predict(s, c, o),
		[
			{
				_tag: "RegisterRunnerPool",
				aggregateId,
				spec: { ...spec, poolId: "z" },
			},
			{
				_tag: "RegisterRunnerPool",
				aggregateId,
				spec: { ...spec, poolId: "a" },
			},
			{
				_tag: "ReserveBalancedSlot",
				aggregateId,
				jobId,
				requirements,
				excludedPoolIds: [],
			},
			release,
			release,
		],
		[
			{ _tag: "ConfigureStationBudget", aggregateId, ceilingMicros: 15 },
			{
				_tag: "SetRunnerPoolHealth",
				aggregateId,
				poolId: "a",
				health: "unhealthy",
				enabled: false,
			},
		],
	);
	expect(station).toMatchObject({ exposureMicros: 9, reservations: [] });
	const complete = {
		_tag: "CompleteJobDispatch",
		aggregateId: jobId,
		settledMicros: 9,
		conclusion: "succeeded",
	} as const;
	const job = verifyDomainTrace(
		JobDispatch.definition,
		(s, c, o) => JobDispatch.predict(s, c, o),
		[
			{
				_tag: "ObserveJobDispatch",
				aggregateId: jobId,
				stationId: aggregateId,
				requirements,
				deadlineSeconds: 60,
			},
			{
				_tag: "BindRunnerStart",
				aggregateId: jobId,
				poolId: "a",
				slotId: release.slotId,
				tier: "local",
				runnerLabel: "linux",
				externalRunnerId: "runner",
				attempts: 1,
			},
			complete,
			complete,
		],
		[
			{ _tag: "FailJobDispatch", aggregateId: jobId, reason: "failed" },
			{ _tag: "ExpireJobDispatch", aggregateId: jobId, reason: "expired" },
		],
	);
	expect(job).toMatchObject({ _tag: "Completed", slotId: release.slotId });
});

it("keeps the roster and epoch in sync with a sealed handoff", () => {
	const aggregateId = "fleet";
	const state = verifyDomainTrace(
		FleetAssignment.definition,
		(s, c, o) => FleetAssignment.predict(s, c, o),
		[
			{
				_tag: "InitializeFleetAssignment",
				aggregateId,
				active: "a",
				members: ["a", "b"],
				nowMs: 1,
				marks: {
					switchAt: 0.9,
					switchBackBelow: 0.8,
					minDwellMs: 100,
					failoverAfterMs: 10,
				},
			},
			{
				_tag: "ProposeBudgetSwitch",
				aggregateId,
				expectedVersion: 1,
				target: "b",
				cause: "exhaustion",
				reason: "quota",
				observedUtilization: 0.95,
				nowMs: 2,
			},
			{
				_tag: "CompleteSealedSwitch",
				aggregateId,
				expectedVersion: 2,
				completedAtMs: 3,
			},
		],
		[
			{
				_tag: "AbortSealedSwitch",
				aggregateId,
				expectedVersion: 2,
				reason: "timeout",
			},
			{
				_tag: "PromoteFailoverStandby",
				aggregateId,
				expectedVersion: 1,
				target: "b",
				failingForMs: 20,
				lossWindowMs: null,
				reason: "down",
				nowMs: 21,
			},
		],
	);
	expect(state).toMatchObject({ _tag: "Active", active: "b", epoch: 2 });
});
it("binds a routing receipt to its reservation and keeps the incumbent during TTL lowering", () => {
	const aggregateId = "fleet";
	const signal = verifyDomainTrace(
		RoutingSignal.definition,
		(s, c, o) => RoutingSignal.predict(s, c, o),
		[
			{
				_tag: "ReserveRoute",
				aggregateId,
				revision: 1,
				observed: 1,
				evidence: "ticket",
			},
			{
				_tag: "SettleRoute",
				aggregateId,
				revision: 1,
				evidence: "ticket",
				success: true,
			},
		],
		[{ _tag: "HoldRoute", aggregateId, revision: 1, observed: 1 }],
	);
	expect(signal._tag).toBe("Applied");
	const incumbent = { provider: "garage", backendId: "garage-west" } as const;
	const route = verifyDomainTrace(
		TrafficRoute.definition,
		(s, c, o) => TrafficRoute.predict(s, c, o),
		[
			{
				_tag: "RegisterTrafficIncumbent",
				aggregateId,
				incumbent,
				ttlSeconds: 300,
				policy: {
					cooldownMs: 60000,
					rollbackCooldownMs: 60000,
					flipWindowMs: 86400000,
					maxSwapsPerWindow: 1,
				},
			},
			{
				_tag: "ProposeBudgetMigration",
				aggregateId,
				to: { provider: "@coop/edge", backendId: "cooperative-east" },
				reason: "quota",
				nowMs: 1000,
				preconditionsMet: true,
			},
		],
		[
			{
				_tag: "RecordTtlLowered",
				aggregateId,
				expectedVersion: 2,
				evidence: {
					previousTtlSeconds: 300,
					loweredTtlSeconds: 30,
					waitedSeconds: 300,
				},
			},
			{
				_tag: "RecordRampStep",
				aggregateId,
				expectedVersion: 3,
				targetWeightPercent: 100,
			},
			{
				_tag: "CompleteTrafficCutover",
				aggregateId,
				expectedVersion: 4,
				completedAtMs: 400000,
			},
			{
				_tag: "RollbackTrafficCutover",
				aggregateId,
				expectedVersion: 3,
				reason: "error",
				rolledBackAtMs: 350000,
			},
			{ _tag: "FlagCutoverReconciliation", aggregateId, reason: "uncertain" },
			{
				_tag: "ResolveTrafficCutoverReconciliation",
				aggregateId,
				expectedVersion: 4,
				resolvedAtMs: 380000,
			},
		],
	);
	expect(route).toMatchObject({ _tag: "TtlLowering", incumbent });
});

const freightDigest = "sha256:release";
const stageId = "prod";
const deliveryRunId = "delivery";
const campId = "camp";
const flowTarget = "target";
const summary = "healthy";
const qualifiedAtMs = 50;
const appliedRevision = "commit-1";

it("qualifies each run once and preserves freight identity through a yank", () => {
	const aggregateId = freightDigest;
	const qualification = {
		_tag: "RecordFreightQualification",
		aggregateId,
		stageId,
		deliveryRunId,
		qualifiedAtMs,
		summary,
	} as const;
	const state = verifyDomainTrace(
		CdFreight.definition,
		(s, c, o) => CdFreight.predict(s, c, o),
		[
			{
				_tag: "RecordFreight",
				aggregateId,
				warehouseId: "warehouse",
				alias: "release",
				recordedAtMs: 0,
				artifacts: [
					{
						kind: "oci-image",
						repository: "org/app",
						reference: "1",
						digest: freightDigest,
					},
				],
			},
			qualification,
			qualification,
			{ _tag: "YankFreight", aggregateId, yankedAtMs: 60, reason: "recalled" },
		],
		[
			{ _tag: "SetFreightAlias", aggregateId, alias: "stable" },
			{
				_tag: "ApproveFreightForStage",
				aggregateId,
				stageId,
				approver: "owner",
				reason: "ready",
				approvedAtMs: 10,
				expiresAtMs: 100,
			},
		],
	);
	expect(state._tag).toBe("Yanked");
});

it("ties stage verification to the active delivery", () => {
	const aggregateId = stageId;
	const state = verifyDomainTrace(
		CdStage.definition,
		(s, c, o) => CdStage.predict(s, c, o),
		stagePromotion(aggregateId, deliveryRunId, freightDigest, appliedRevision),
		[
			{
				_tag: "FailStagePromotion",
				aggregateId,
				deliveryRunId,
				reason: "timeout",
			},
			{ _tag: "ReverifyStageFreight", aggregateId, deliveryRunId, nowMs: 100 },
			{ _tag: "AbortStageVerification", aggregateId, reason: "cancel" },
		],
	);
	expect(state).toMatchObject({
		_tag: "Idle",
		currentVerified: true,
		currentRevision: appliedRevision,
	});
});

it("preserves the verified delivery revision on a late failure", () => {
	const aggregateId = deliveryRunId;
	const start = {
		_tag: "StartDeliveryRun",
		aggregateId,
		stageId,
		campId,
		freightDigest,
		previousRevision: null,
		flowKind: "gitops-pull",
		flowTarget,
		requiresApproval: false,
		implicitHealthVerification: true,
		triggerPullSync: false,
		requestedAtMs: 1,
	} as const;
	const state = verifyDomainTrace(
		CdDeliveryRun.definition,
		(s, c, o) => CdDeliveryRun.predict(s, c, o),
		[
			start,
			{
				_tag: "RecordDeliveryRevisionCommitted",
				aggregateId,
				revision: appliedRevision,
				targetRef: "ref",
			},
			{
				_tag: "RecordDeliveryConvergence",
				aggregateId,
				appliedRevision,
				outOfSyncCount: 0,
				summary,
			},
			{
				_tag: "RecordDeliveryVerification",
				aggregateId,
				passed: true,
				implicit: true,
				summary,
				verifiedAtMs: 40,
			},
			{ _tag: "CompleteDeliveryRun", aggregateId, qualifiedAtMs },
			{ _tag: "FailDeliveryRun", aggregateId, reason: "late" },
		],
		[
			{ ...start, requiresApproval: true },
			{ _tag: "ApproveDeliveryRun", aggregateId, approver: "owner" },
			{
				_tag: "RecordDeliveryPullRequestOpened",
				aggregateId,
				revision: appliedRevision,
				prId: "1",
				prUrl: "https://example.test/pr/1",
				headBranch: "release",
				targetRef: "main",
			},
			{
				_tag: "RecordDeliveryPullRequestMerged",
				aggregateId,
				prId: "1",
				mergeRevision: appliedRevision,
				summary,
			},
			{
				_tag: "RollbackDeliveryRun",
				aggregateId,
				rollbackRevision: null,
				reason: "failure",
			},
		],
	);
	expect(state).toMatchObject({ _tag: "Completed", appliedRevision });
});

it("preserves a completed realization when failure is delivered late", () => {
	const aggregateId = "promotion";
	const state = verifyDomainTrace(
		CdPromotion.definition,
		(s, c, o) => CdPromotion.predict(s, c, o),
		[
			{
				_tag: "RequestCdPromotion",
				aggregateId,
				campId,
				freightDigest,
				requiresApproval: true,
			},
			{ _tag: "ApproveCdPromotion", aggregateId, approver: "owner" },
			{ _tag: "RecordCdRealization", aggregateId, realizationRef: "realized" },
			{ _tag: "RecordCdVerification", aggregateId, passed: true, summary },
			{ _tag: "CompleteCdPromotion", aggregateId },
			{ _tag: "FailCdPromotion", aggregateId, reason: "late" },
		],
		[{ _tag: "RollbackCdPromotion", aggregateId, reason: "failure" }],
	);
	expect(state).toMatchObject({
		_tag: "Completed",
		realizationRef: "realized",
	});
});

it("retains the owner across bootstrap, rotation, session reuse and revocation", () => {
	const principalId = PrincipalId.make("owner");
	const context = Context.make(CurrentAuthActor, {
		_tag: "Owner",
		principalId,
	});
	const aggregateId = "workspace";
	const issuerOrigin = "https://auth.example.test";
	const signingKeyFingerprint = "sha256:11112222333344445555666677778888";
	const boxId = "laptop";
	const workspace = verifyDomainTrace(
		AuthWorkspace.definition,
		(s, c, o) => AuthWorkspace.predict(s, c, { ...o, context }),
		[
			{
				_tag: "BeginOnboarding",
				aggregateId,
				profileName: "default",
				stage: "dev",
				vaultProvider: "owner-store",
				signingKeyLocator: "owner://AUTH_KEY",
				initialBoxId: boxId,
			},
			{
				_tag: "ConfigureBetterAuthIssuer",
				aggregateId,
				issuerOrigin,
				basePath: "/api/auth",
				storageKind: "sqlite-shared",
			},
			{
				_tag: "CompleteIssuerBootstrap",
				aggregateId,
				signingKeyFingerprint,
				reusableAcrossBoxes: true,
			},
			{
				_tag: "RotateSigningKey",
				aggregateId,
				nextSigningKeyLocator: "owner://NEXT_KEY",
			},
		],
		[
			{ _tag: "FailIssuerBootstrap", aggregateId, reason: "timeout" },
			{ _tag: "AuthorizeBox", aggregateId, boxId: "desktop" },
		],
	);
	expect(workspace._tag).toBe("ProvisioningIssuer");
	const session = verifyDomainTrace(
		AuthSession.definition,
		(s, c, o) => AuthSession.predict(s, c, { ...o, context }),
		[
			{
				_tag: "EstablishAuthSession",
				aggregateId: "session",
				workspaceId: aggregateId,
				issuerOrigin,
				handleDigest: "sha256:00112233445566778899aabbccddeeff",
				signingKeyFingerprint,
				boxId,
				ttlSeconds: 3600,
				allowCrossBoxReuse: true,
			},
			{
				_tag: "ResumeAuthSession",
				aggregateId: "session",
				boxId,
				signingKeyFingerprint,
				boxAuthorizedByWorkspace: true,
			},
			{ _tag: "RevokeAuthSession", aggregateId: "session", reason: "logout" },
		],
		[
			{
				_tag: "RefreshAuthSession",
				aggregateId: "session",
				boxId,
				nextHandleDigest: "sha256:11112222333344445555666677778888",
				signingKeyFingerprint,
				ttlSeconds: 1800,
			},
		],
	);
	expect(session).toMatchObject({ _tag: "Revoked", principalId });
});

it("checks fanout completion and early halt against the registered rules", () => {
	const aggregateId = "wave";
	const outcome = {
		_tag: "RecordFanoutCampOutcome",
		aggregateId,
		succeeded: true,
		reason: null,
	} as const;
	const result = verifyDomainTrace(
		CdFanout.definition,
		(s, c, o) => CdFanout.predict(s, c, o),
		[
			{
				_tag: "StartCdFanout",
				aggregateId,
				freightDigest,
				campIds: ["a", "b"],
				maxFailures: 0,
			},
			{ ...outcome, campId: "a" },
			{ ...outcome, campId: "b" },
		],
		[{ ...outcome, campId: "b", succeeded: false, reason: "failure" }],
	);
	expect(result._tag).toBe("Completed");
});

it("rejects a balanced budget that hides a negative hold", () => {
	const hold = { providerId: "p", uncertain: false, expiresAtMs: null };
	const state = Schema.decodeSync(BudgetAccount.definition.state)({
		...BudgetAccount.definition.initial,
		ceilingMicros: 0,
		holds: [
			{ ...hold, holdId: "positive", amountMicros: 1 },
			{ ...hold, holdId: "negative", amountMicros: -1 },
		],
	});
	const rules = BudgetAccount.definition.invariants;
	expect(rules?.holdBalance?.(state)).toBe(true);
	expect(rules?.nonnegativeAmounts?.(state)).toBe(false);
});

it("excludes duplicate fleet keys and underfunded reservations from induction", () => {
	const reservation = {
		slotId: "slot-1-a",
		jobId: "j1",
		poolId: "a",
		tier: "local",
		runnerLabel: "linux",
		payer: "local",
		reservedMicros: 2,
	};
	const pool = {
		poolId: "a",
		tier: "local",
		role: "primary",
		runnerLabel: "linux",
		payer: "local",
		concurrency: 2,
		activeJobs: 2,
		costPerMinuteMicros: 2,
		payerBudgetMicros: null,
		isolated: false,
		docker: true,
		publicRepositories: false,
		health: "healthy",
		enabled: true,
	} as const;
	const payer = { payer: "local", exposureMicros: 4 };
	const state = {
		...StationFleet.definition.initial,
		nextSlotSeq: 2,
		exposureMicros: 4,
		pools: [pool],
		payerExposure: [payer],
		reservations: [
			reservation,
			{ ...reservation, slotId: "slot-2-a", jobId: "j2" },
		],
	};
	const decode = Schema.decodeSync(StationFleet.definition.state);
	const rules = StationFleet.definition.invariants;
	for (const rule of Object.values(rules ?? {}))
		expect(rule(decode(state))).toBe(true);
	expect(
		rules?.uniqueSlots?.(
			decode({
				...state,
				reservations: [reservation, { ...reservation, jobId: "j2" }],
			}),
		),
	).toBe(false);
	expect(rules?.uniquePools?.(decode({ ...state, pools: [pool, pool] }))).toBe(
		false,
	);
	expect(
		rules?.uniquePayers?.(decode({ ...state, payerExposure: [payer, payer] })),
	).toBe(false);
	for (const entry of [
		{ ...payer, payer: "other" },
		{ ...payer, exposureMicros: 3 },
	]) {
		const underfunded = decode({
			...state,
			exposureMicros: entry.exposureMicros,
			payerExposure: [entry],
		});
		expect(rules?.payerBalance?.(underfunded)).toBe(true);
		expect(rules?.fundedReservations?.(underfunded)).toBe(false);
	}
});

it("keeps the completed freight across supersession, a manual hold and slot reconfiguration", () => {
	const [configure, request, verify, complete] = stagePromotion(
		stageId,
		deliveryRunId,
		freightDigest,
		appliedRevision,
	);
	const origin = (slotId: string) =>
		({
			slotId,
			warehouseId: "warehouse",
			upstreamStages: [],
			availabilityStrategy: "direct",
			quorumCount: null,
			requiredSoakMs: 0,
			autoPromotion: "newest",
		}) as const;
	const slots = ["blue", "green", "red"].map(origin);
	const config = { ...configure.config, originSlots: slots };
	const run = { ...request, originSlot: "blue", isLatestCandidate: false };
	const queued = {
		...request,
		originSlot: "green",
		freightDigest: "sha256:queued",
		deliveryRunId: "queued",
	};
	const replacement = {
		...queued,
		freightDigest: "sha256:replacement",
		deliveryRunId: "replacement",
	};
	let state = CdStage.definition.initial;
	const tags: string[][] = [];
	const decode = Schema.decodeUnknownSync(
		Schema.Union(CdStage.definition.commands),
	);
	const isEvent = Schema.is(Schema.Union(CdStage.definition.events));
	for (const input of [
		{ ...configure, config },
		run,
		verify,
		queued,
		replacement,
		complete,
		{
			...configure,
			config: {
				...config,
				originSlots: [
					origin("green"),
					{ ...origin("blue"), autoPromotion: "manual" },
					origin("orange"),
				],
			},
		},
	] as const) {
		const command = decode(input);
		const result = CdStage.predict(state, command, {
			now: DateTime.makeUnsafe(1000),
		});
		if (result._tag !== "Accepted") throw new Error(result._tag);
		const { state: after, events } = result;
		expect(Schema.is(CdStage.definition.state)(after)).toBe(true);
		for (const check of Object.values(CdStage.definition.invariants ?? {}))
			expect(check(after)).toBe(true);
		for (const check of Object.values(CdStage.definition.transitions ?? {}))
			expect(check({ before: state, after, events, command })).toBe(true);
		expect(events.every(isEvent)).toBe(true);
		tags.push(events.map((e) => e._tag));
		state = after;
	}
	expect(tags.slice(-3)).toEqual([
		["StagePromotionSuperseded", "StagePromotionQueued"],
		[
			"StagePromotionCompleted",
			"StageAutoPromotionHoldSet",
			"StagePromotionStarted",
		],
		["CdStageConfigured", "StageAutoPromotionHoldCleared"],
	]);
	expect(state).toMatchObject({
		_tag: "Promoting",
		activeRunId: "replacement",
		activeFreightDigest: replacement.freightDigest,
		currentVerified: true,
		currentFreightDigest: freightDigest,
		lastVerifiedAtMs: 50,
		slots: [
			{ slotId: "green" },
			{
				slotId: "blue",
				currentFreightDigest: freightDigest,
				autoPromotionHeld: false,
				heldFreightDigest: null,
			},
			{ slotId: "orange", currentFreightDigest: null },
		],
	});
});

function pricedFleet(size: number, price: number, limit: number | null) {
	return Schema.decodeSync(StationFleetState)({
		...StationFleet.definition.initial,
		exposureMicros: size - 1,
		payerExposure: Array.from({ length: size }, (_, i) => ({
			payer: `payer-${i}`,
			exposureMicros: i === size - 1 ? 0 : 1,
		})),
		pools: Array.from({ length: size }, (_, i) => ({
			poolId: `pool-${i}`,
			tier: "local",
			role: "primary",
			runnerLabel: "linux",
			concurrency: 1,
			activeJobs: 0,
			costPerMinuteMicros: price,
			payer: `payer-${i}`,
			payerBudgetMicros: limit,
			isolated: false,
			docker: true,
			publicRepositories: false,
			health: "healthy",
			enabled: true,
		})),
	});
}
function reservePriced(
	state: StationFleetState,
	minutes: number,
	excludedPoolIds: string[] = [],
) {
	return StationFleet.predict(
		state,
		Schema.decodeSync(ReserveBalancedSlot)({
			_tag: "ReserveBalancedSlot",
			aggregateId: "station",
			jobId: "job",
			excludedPoolIds,
			requirements: {
				minutes,
				needsDocker: true,
				isolationRequired: false,
				publicRepository: false,
			},
		}),
		{ now: DateTime.makeUnsafe(1000) },
	);
}
it.each([31, 32, 128])(
	"honors exact payer limits and exclusions with %i payers",
	(size) => {
		const fleet = pricedFleet(size, 3, 15);
		const accepted = reservePriced(fleet, 5);
		expect(accepted._tag).toBe("Accepted");
		if (accepted._tag !== "Accepted") throw new Error("Expected a reservation");
		expect(accepted.events[0]).toMatchObject({
			poolId: `pool-${size - 1}`,
			reservedMicros: 15,
		});
		expect(accepted.state.exposureMicros).toBe(size - 1 + 15);
		expect(reservePriced(fleet, 5, [`pool-${size - 1}`])._tag).toBe("Rejected");
		expect(reservePriced(pricedFleet(size, 3, null), 5)._tag).toBe("Accepted");
	},
);
it("checks reservation costs at the safe integer boundary", () => {
	const state = pricedFleet(1, Number.MAX_SAFE_INTEGER, null);
	expect(reservePriced(state, 1)._tag).toBe("Accepted");
	for (const rate of [2 ** 52, Number.MAX_SAFE_INTEGER])
		expect(reservePriced(pricedFleet(1, rate, 0), 2)).toMatchObject({
			_tag: "Rejected",
			rejection: {
				_tag: "NoEligibleRunnerPool",
				reasons: ["pool-0:cost-overflow"],
			},
		});
});

it("rejects overflow of existing exposure before emitting a reservation", () => {
	const limit = Number.MAX_SAFE_INTEGER;
	const state = pricedFleet(2, limit, null);
	const result = reservePriced(state, 1);
	expect(result).toMatchObject({
		_tag: "Rejected",
		rejection: {
			_tag: "NoEligibleRunnerPool",
			reasons: ["pool-0:exposure-overflow"],
		},
	});
	expect(state.exposureMicros).toBe(1);
	expect(state.reservations).toHaveLength(0);
	const exact = reservePriced(pricedFleet(2, limit - 1, null), 1);
	expect(exact).toMatchObject({
		_tag: "Accepted",
		state: { exposureMicros: limit },
	});
});
