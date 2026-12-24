import { createSecretKey, randomBytes } from "node:crypto";
import { create, toJson } from "@bufbuild/protobuf";
import { type EventPosition, parseFenceToken } from "@hobo/core";
import {
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { sha256Digest } from "../../src/artifacts/digest.js";
import { releaseId } from "../../src/builds/release.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import type { CdContext, Digest } from "../../src/ports.js";
import {
	createPlanGeneration,
	inspectReleasePlan,
	type ReleasePlanInput,
} from "../../src/promotion/release-plan.js";
import { createReleaseOperations } from "../../src/reconcile/release-operations.js";
import { releaseRolloutStream } from "../../src/rollout/release-controller.js";
import {
	createCdControlApi,
	type ReleaseReadAccess,
} from "../../src/service/index.js";
import { createClock, createJournal, T0 } from "../journal.js";
import { asCamp, asReconciler } from "./fakes.js";
import { setupApi } from "./harness.js";

const hash = (s: string) => sha256Digest(new TextEncoder().encode(s));
export const app = "shop";
const tenant = "t1";
export const proof = hash("evidence");
const asset = hash("asset");

type ReaderFixture = {
	through?: EventPosition | undefined;
	healthy?: boolean;
	unhealthy?: boolean;
	wrongRevision?: boolean;
	principal: string;
	tenant: string;
	apps: string[];
	allowed: boolean;
	pendingApprovals?: number;
	reasons?: string[];
	closedWindow?: { planId: Digest; stepIds: string[] };
};
type Rollout = Readonly<{
	version?: string;
	content?: string;
	generation?: number;
	operation?: "assign" | "deploy" | "publish" | "shift" | "restore";
	member?: "static" | "lambda" | "ios";
	percent?: number;
	resourceId?: string;
	requestDigest?: Digest;
}>;

const PLATFORMS = {
	static: { os: "portable", arch: "universal", entry: "index.html" },
	lambda: { os: "linux", arch: "x64", entry: "index.handler" },
	ios: { os: "ios", arch: "arm64", entry: "Shop.ipa" },
} as const;
export function releaseWorld() {
	const env = setupApi();
	const clock = createClock();
	const store = createJournal(clock, "reconcile");
	const ctx: CdContext = {
		tenant,
		now: clock.now,
		principal: { kind: "service", id: "private-operator" },
	};
	const accessState: ReaderFixture = {
		principal: "private-reader",
		tenant,
		apps: [app],
		allowed: true,
	};
	let targetId = hash("none");
	const access: ReleaseReadAccess = {
		cursorKey: createSecretKey(randomBytes(32)),
		async authenticate() {
			return accessState.allowed
				? {
						ctx: {
							...ctx,
							tenant: accessState.tenant,
							principal: { kind: "service", id: accessState.principal },
						},
						apps: accessState.apps,
					}
				: undefined;
		},
		async compactedThrough() {
			return accessState.through;
		},
		async details() {
			return {
				assurance: "identical-bytes",
				observed: {
					targetId,
					revision: asset,
					currentVersion: "3.1.0",
					previousVersion: "3.0.0",
					observedAt: clock.now(),
					exposure: { unit: "assignments", numerator: 1, denominator: 1 },
				},
				pendingApprovals: accessState.pendingApprovals ?? 1,
				nextActions: ["approve", "execute", "retry", "resolve-uncertain"],
				...(accessState.closedWindow && {
					closedWindow: accessState.closedWindow,
				}),
				reasons: accessState.reasons ?? [
					"APPROVAL_REQUIRED",
					"private-operator",
				],
				health: accessState.healthy
					? {
							state: accessState.unhealthy ? "unhealthy" : "healthy",
							action: "advance",
							reason: "HEALTHY",
							verdict: 1,
							healthyForMs: 90000,
							latest: {
								tenant,
								targetId,
								stepId: "publish",
								source: "probe",
								revision: accessState.wrongRevision ? hash("wrong") : asset,
								windowStart: T0 - 1000,
								windowEnd: T0,
								numerator: 1,
								denominator: 1,
								observedAt: T0,
								unit: "assignments",
								evidence: "available",
							},
						}
					: {
							state: "unknown",
							action: "hold",
							reason: "INSUFFICIENT_EVIDENCE",
							verdict: 0,
							healthyForMs: 0,
						},
			};
		},
	};
	const api = createCdControlApi({
		tenant,
		now: clock.now,
		store,
		cd: env.cd,
		releaseReads: access,
		streamBatch: 13,
		streamMaxMs: 30,
		streamPollMs: 2,
	});
	async function add(
		version: string,
		application = app,
		providerOnly = false,
		content = "asset",
		member: Rollout["member"] = "static",
	) {
		const release = create(ReleaseRecordSchema, {
			v: 1,
			app: application,
			version,
			members: [
				providerOnly
					? {
							type: "staged",
							key: "web",
							os: "portable",
							arch: "universal",
							entry: "",
							subject: {
								case: "revision",
								value: {
									provider: "host",
									account: "team-a",
									project: "front",
									id: `build-${version}`,
								},
							},
						}
					: {
							...PLATFORMS[member],
							type: member,
							key: "web",
							subject: { case: "content", value: hash(content) },
						},
			],
		});
		const id = releaseId(release);
		const record = create(ReleaseRecordedRecordSchema, {
			releaseId: id,
			release,
			recordedAt: new Date(T0).toISOString(),
			recordedBy: "private-operator",
			bindings: [
				{
					key: "web",
					buildId: providerOnly ? "" : hash("build"),
					evidenceRefs: [proof],
				},
			],
		});
		await store.append(
			CD_STREAMS.release(hash(JSON.stringify([tenant, application, version]))),
			[
				{
					type: CD_EVENTS.ReleaseRecorded,
					data: toJson(ReleaseRecordedRecordSchema, record),
				},
			],
			{ expectedSeq: 0, tenant, actor: ctx.principal },
		);
		return { release, id };
	}
	const releases = new Map<string, Awaited<ReturnType<typeof add>>>();
	async function prepare(
		provider = "host",
		recovery: "restore" | "unavailable" = "restore",
		{
			version = "3.1.0",
			content = "asset",
			generation = 0,
			operation = "deploy",
			percent = 100,
			resourceId = "main",
			member = "static",
		}: Rollout = {},
	) {
		const known = releases.get(version);
		const { release, id } =
			known ?? (await add(version, app, false, content, member));
		releases.set(version, { release, id });
		const expiresAt = T0 + 60000;
		const target = {
			app,
			campId: "eu",
			account: "team-a",
			project: "front",
			provider,
			environment: "production",
			resourceId,
		};
		const action = {
			type: member,
			os: PLATFORMS[member].os,
			arch: PLATFORMS[member].arch,
			subject: "content",
			mediaType: "application/zip",
			runtime: "browser",
			approvalScope: "production",
			recovery,
			operation,
			assurance: "identical-bytes",
			unit: "assignments",
			percentages: [percent],
		} as const;
		const input: ReleasePlanInput = {
			release,
			generation,
			expiresAt,
			currency: "USD",
			ceilingMinor: 500,
			stepOrder: ["publish"],
			assignments: [
				{
					target,
					operation: action.operation,
					runtime: action.runtime,
					mediaType: action.mediaType,
					approvalScope: action.approvalScope,
					recovery: action.recovery,
					assurance: action.assurance,
					exposure: { unit: action.unit, percent },
					stepId: "publish",
					memberKey: "web",
					predecessorId: "3.0.0",
					stateVersion: "7",
					dependencyIds: [],
					costMinor: 45,
					configDigest: proof,
					secretVersionDigests: [hash("private-version")],
					evidenceDigests: [proof],
					policyVersion: proof,
					compatibilityDigest: proof,
					probe: {
						tenant,
						target,
						revision: "cap-1",
						observedAt: T0,
						expiresAt,
						actions: [action],
					},
				},
			],
		};
		const checked = inspectReleasePlan(input, ctx);
		if (!checked.ok) throw new Error("Invalid fixture plan");
		const plan = checked.value;
		const assignment = plan.assignments[0];
		if (!assignment) throw new Error("Missing fixture step");
		targetId = assignment.targetId;
		return { plan, id, expiresAt, targetId, input };
	}
	async function deploy(
		uncertain = false,
		provider = "host",
		rollout: Rollout = {},
	) {
		const { plan, id, expiresAt } = await prepare(provider, "restore", rollout);
		const claimed = await createPlanGeneration(store, tenant, app).claim(
			plan,
			ctx,
		);
		if (!claimed.accepted) throw new Error("Fixture plan was refused");
		const operations = createReleaseOperations(store, {
			tenant,
			async holds() {
				return true;
			},
			async authorize() {
				return true;
			},
		});
		const result = await operations.perform(
			{
				plan,
				targetId,
				stepId: "publish",
				action: rollout.operation ?? "deploy",
				requestDigest: rollout.requestDigest ?? proof,
				idempotencyKey: `private-idempotency-${plan.generation}`,
			},
			{
				reconcilerId: asReconciler("r1"),
				campId: asCamp("eu"),
				holderId: "private-holder",
				fence: parseFenceToken("1"),
				expiresAtMs: expiresAt,
			},
			{
				idempotent: false,
				async observe() {
					return { status: "unknown" };
				},
				async send() {
					if (uncertain) throw new Error("private-provider-error");
					return proof;
				},
			},
			ctx,
		);
		if (!result.ok) throw new Error("Fixture operation missing");
		return {
			plan,
			releaseId: id,
			planId: plan.planDigest,
			operationId: result.value.operationId,
			targetId,
		};
	}
	type Deployed = Awaited<ReturnType<typeof deploy>>;
	async function observe(
		{ plan, planId }: Deployed,
		status: "READY" | "POLICY" | "HEALTH_BREACH",
		expectedSeq = 0,
	) {
		await store.append(
			releaseRolloutStream(plan),
			[
				{
					type: "release.StepObserved",
					data: {
						planDigest: planId,
						stepId: "publish",
						startedAt: T0,
						status,
					},
				},
			],
			{ tenant, actor: ctx.principal, expectedSeq },
		);
	}
	async function settle(status: "READY" | "HEALTH_BREACH", rollout: Rollout) {
		const deployed = await deploy(false, "host", rollout);
		await observe(deployed, status);
		return deployed;
	}
	async function recover(failed: Deployed, rollout: Rollout) {
		const restored = await deploy(false, "host", {
			...rollout,
			operation: "restore",
			requestDigest: hash("recovery request"),
		});
		const { operationId, planId } = restored;
		const data = {
			operationId,
			stepId: "publish",
			planDigest: planId,
			sourcePlan: failed.planId,
			sourceStep: "publish",
			at: ctx.now(),
		};
		let expectedSeq = 0;
		const record = async (type: string, status?: "READY" | "HEALTH_BREACH") => {
			await store.append(
				`cd-recovery-${operationId}`,
				[{ type, data: { ...data, ...(status && { status }) } }],
				{ tenant, actor: ctx.principal, expectedSeq: expectedSeq++ },
			);
		};
		await record("release.RecoveryRequested");
		await record("release.RecoveryObserved", "READY");
		return {
			...restored,
			observeRecovery: (status: "READY" | "HEALTH_BREACH") =>
				record("release.RecoveryObserved", status),
		};
	}
	async function withdraw(id: string, version: string) {
		await store.append(
			CD_STREAMS.release(hash(JSON.stringify([tenant, app, version]))),
			[
				{
					type: CD_EVENTS.ReleaseWithdrawn,
					data: {
						releaseId: id,
						withdrawnAt: new Date(ctx.now()).toISOString(),
						withdrawnBy: "private-operator",
						reason: "private-reason",
					},
				},
			],
			{ tenant, actor: ctx.principal, expectedSeq: 1 },
		);
	}
	return {
		api,
		service: env.service,
		store,
		ctx,
		accessState,
		access,
		clock,
		add,
		prepare,
		deploy,
		settle,
		observe,
		recover,
		withdraw,
	};
}
