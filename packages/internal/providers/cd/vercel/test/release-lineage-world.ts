import { createSecretKey, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import {
	CD_EVENTS,
	CD_STREAMS,
	type Digest,
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
	SET_SCHEMA,
	SetOrigin,
	SetRecordSchema,
	VerificationVerdict,
} from "@hobo/cd-core";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { releaseId } from "@hobo/cd-core/builds";
import {
	createPlanGeneration,
	inspectReleasePlan,
} from "@hobo/cd-core/promotion";
import { releaseOperationId } from "@hobo/cd-core/reconcile";
import { releaseRolloutStream } from "@hobo/cd-core/rollout";
import {
	createCdControlApi,
	followStream,
	NEVER_STARTED,
	RELEASE_ACTION_REASONS,
} from "@hobo/cd-core/service";
import { openCdRuntime } from "@hobo/cli/cd-platform";
import type { PrincipalRef } from "@hobo/core";
import { z } from "zod";
import { createCdHttpEntry } from "../src/index.js";
import { digest } from "./operator-world.js";

const proof = digest("evidence");
const canonicalDigest = <T>(value: T) => digest(canonicalJson(value));
const owner: PrincipalRef = { kind: "user", id: "author" };
const reviewer: PrincipalRef = { kind: "user", id: "reviewer" };
type Condition = Readonly<{
	closedWindow?: Readonly<{ planId: Digest; stepIds: readonly string[] }>;
	healthy?: boolean;
	unhealthy?: boolean;
	liveRevision?: string;
	reasons?: readonly string[];
}>;
type Rollout = Readonly<{
	app: string;
	version: string;
	generation: number;
	operation?: "deploy" | "restore";
	alsoTo?: readonly string[];
}>;

export async function openLineageWorld() {
	const home = await mkdtemp(join(tmpdir(), "hobo-release-lineage-"));
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: true,
	});
	if (!opened.ok) throw new Error("Runtime unavailable");
	const runtime = opened.value;
	const { store, cd } = runtime;
	const { tenant } = runtime.config;
	const { now } = runtime.ctx;
	const ctx = { tenant, principal: owner, now };
	const conditions = new Map<string, Condition>();
	const targets = new Map<string, Readonly<{ id: Digest; revision: Digest }>>();
	const recorded = new Set<string>();

	async function prepare({
		app,
		version,
		generation,
		operation,
		alsoTo = [],
	}: Rollout) {
		const revision = digest(`${app} ${version}`);
		const release = create(ReleaseRecordSchema, {
			v: 1,
			app,
			version,
			members: [
				{
					type: "static",
					key: "web",
					os: "portable",
					arch: "universal",
					entry: "index.html",
					subject: { case: "content", value: revision },
				},
			],
		});
		const id = releaseId(release);
		if (!recorded.has(id)) {
			recorded.add(id);
			await store.append(
				CD_STREAMS.release(digest(JSON.stringify([tenant, app, version]))),
				[
					{
						type: CD_EVENTS.ReleaseRecorded,
						data: toJson(
							ReleaseRecordedRecordSchema,
							create(ReleaseRecordedRecordSchema, {
								releaseId: id,
								release,
								recordedAt: new Date(now()).toISOString(),
								recordedBy: owner.id,
								bindings: [
									{
										key: "web",
										buildId: digest("build"),
										evidenceRefs: [proof],
									},
								],
							}),
						),
					},
				],
				{ tenant, actor: owner, expectedSeq: 0 },
			);
		}
		const expiresAt = now() + 600_000;
		const target = {
			app,
			campId: "production",
			account: "team-a",
			project: "front",
			provider: "host",
			environment: "production",
			resourceId: "main",
		};
		const action = {
			type: "static",
			os: "portable",
			arch: "universal",
			subject: "content",
			mediaType: "application/zip",
			runtime: "browser",
			approvalScope: "production",
			recovery: "restore",
			operation: operation ?? "deploy",
			assurance: "identical-bytes",
			unit: "assignments",
			percentages: [100],
		} as const;
		const checked = inspectReleasePlan(
			{
				release,
				generation,
				expiresAt,
				currency: "USD",
				ceilingMinor: 500,
				stepOrder: ["publish", ...alsoTo],
				assignments: ["publish", ...alsoTo].map((stepId) => {
					const destination =
						stepId === "publish" ? target : { ...target, resourceId: stepId };
					return {
						target: destination,
						operation: action.operation,
						runtime: action.runtime,
						mediaType: action.mediaType,
						approvalScope: action.approvalScope,
						recovery: action.recovery,
						assurance: action.assurance,
						exposure: { unit: action.unit, percent: 100 },
						stepId,
						memberKey: "web",
						predecessorId: "2.3.0",
						stateVersion: "7",
						dependencyIds: [],
						costMinor: 45,
						configDigest: proof,
						secretVersionDigests: [digest("secret version")],
						evidenceDigests: [proof],
						policyVersion: proof,
						compatibilityDigest: proof,
						probe: {
							tenant,
							target: destination,
							revision: "cap-1",
							observedAt: now(),
							expiresAt,
							actions: [action],
						},
					};
				}),
			},
			ctx,
		);
		const assignment = checked.ok ? checked.value.assignments[0] : undefined;
		if (!checked.ok || !assignment) throw new Error("The plan was refused");
		targets.set(id, { id: assignment.targetId, revision });
		return {
			plan: checked.value,
			planId: checked.value.planDigest,
			releaseId: id,
			targetId: assignment.targetId,
			version,
			revision,
		};
	}
	async function accept(rollout: Rollout) {
		const prepared = await prepare(rollout);
		const claimed = await createPlanGeneration(
			store,
			tenant,
			rollout.app,
		).claim(prepared.plan, ctx);
		if (!claimed.accepted) throw new Error("The generation was refused");
		return prepared;
	}
	async function operate(rollout: Rollout) {
		const accepted = await accept(rollout);
		const { plan, planId, targetId } = accepted;
		const action = rollout.operation ?? "deploy";
		const operationId = releaseOperationId({
			plan,
			targetId,
			stepId: "publish",
			action,
		});
		const data = {
			operationId,
			planDigest: planId,
			targetId,
			stepId: "publish",
			action,
			requestDigest: proof,
			approvedGeneration: plan.generation,
			fence: "1",
		};
		await store.append(
			`cd-operation-${operationId}`,
			[
				{ type: "release.OperationIntent", data },
				{
					type: "release.OperationAccepted",
					data: { ...data, evidenceDigest: proof },
				},
			],
			{ tenant, actor: owner, expectedSeq: 0 },
		);
		return { ...accepted, operationId };
	}
	async function settle(
		rollout: Rollout,
		status: "READY" | "HEALTH_BREACH" | "POLICY",
	) {
		const operated = await operate(rollout);
		const { plan, planId } = operated;
		await store.append(
			releaseRolloutStream(plan),
			[
				{
					type: "release.StepObserved",
					data: {
						planDigest: planId,
						stepId: "publish",
						startedAt: now(),
						status,
					},
				},
			],
			{ tenant, actor: owner, expectedSeq: 0 },
		);
		return operated;
	}
	async function interrupt(rollout: Rollout, currentSetId?: string) {
		const accepted = await accept(rollout);
		const { plan, planId, targetId } = accepted;
		const operationId = releaseOperationId({
			plan,
			targetId,
			stepId: "publish",
			action: "deploy",
		});
		const data = {
			operationId,
			planDigest: planId,
			targetId,
			stepId: "publish",
			action: "deploy",
			requestDigest: proof,
			approvedGeneration: plan.generation,
			fence: "1",
		};
		const recorded = { tenant, actor: owner, expectedSeq: 0 };
		await store.append(
			`cd-operation-${operationId}`,
			[
				{ type: "release.OperationIntent", data },
				{ type: "release.OperationUncertain", data },
			],
			recorded,
		);
		await store.append(
			releaseRolloutStream(plan),
			[
				{
					type: "release.StepObserved",
					data: {
						planDigest: planId,
						stepId: "publish",
						startedAt: now(),
						status: "UNKNOWN_OUTCOME",
					},
				},
			],
			recorded,
		);
		if (currentSetId)
			await store.append(
				CD_STREAMS.campSpec("production"),
				[
					{
						type: CD_EVENTS.SetCreated,
						data: toJson(
							SetRecordSchema,
							create(SetRecordSchema, {
								schemaVersion: SET_SCHEMA,
								setId: currentSetId,
								tenant,
								campId: "production",
								buildId: digest("build"),
								planHash: proof,
								contentHash: proof,
								resolvedSetDigest: proof,
								resolvedSetBytes: 1n,
								origin: SetOrigin.PROMOTION,
								gateDecisionId: "gate_1",
								createdAt: new Date(now()).toISOString(),
							}),
						),
					},
				],
				recorded,
			);
		return { ...accepted, operationId };
	}
	async function abandon(rollout: Rollout) {
		const accepted = await accept(rollout);
		const { plan, planId, targetId } = accepted;
		const operationId = releaseOperationId({
			plan,
			targetId,
			stepId: "publish",
			action: "deploy",
		});
		const request = {
			operationId,
			requestDigest: proof,
			generation: plan.generation,
			planDigest: planId,
		};
		const evidenceRefs = [planId, operationId, proof];
		const requestRef = digest(`request ${operationId}`);
		const follow = followStream(tenant, rollout.app);
		const recorded = { tenant, actor: owner };
		await store.append(
			follow,
			[
				{
					type: "release.ObservationScheduled",
					data: {
						...request,
						requestRef,
						actor: canonicalDigest(owner),
						admission: canonicalDigest(evidenceRefs),
						request: { subjectId: accepted.releaseId },
					},
				},
			],
			{ ...recorded, expectedSeq: 0 },
		);
		await store.append(
			`cd-release-command-${requestRef}`,
			[
				{ type: "release.CommandClaimed", data: request },
				{
					type: "release.CommandDecided",
					data: {
						...request,
						response: {
							v: 1,
							decision: "accepted",
							reason: "ACCEPTED",
							observedAt: now(),
							remediation: RELEASE_ACTION_REASONS.ACCEPTED[1],
							evidenceRefs,
							app: rollout.app,
							subjectId: accepted.releaseId,
							operationId,
						},
					},
				},
			],
			{ ...recorded, expectedSeq: 0 },
		);
		await store.append(
			follow,
			[
				{
					type: "release.ObservationStopped",
					data: { ...request, reason: NEVER_STARTED },
				},
			],
			{ ...recorded, expectedSeq: 1 },
		);
		return { ...accepted, operationId };
	}
	async function reject(rollout: Rollout) {
		const prepared = await prepare(rollout);
		const { plan, planId, targetId } = prepared;
		const events = [
			["release.PlanProposed", "propose", owner],
			["release.PlanRejected", "reject", reviewer],
		] as const;
		for (const [expectedSeq, [type, action, actor]] of events.entries())
			await store.append(
				`cd-release-controller-${planId}`,
				[
					{
						type,
						data: {
							plan,
							planDigest: planId,
							releaseId: prepared.releaseId,
							operationId: releaseOperationId({
								plan,
								targetId,
								stepId: "publish",
								action,
							}),
							requestDigest: proof,
						},
					},
				],
				{ tenant, actor, expectedSeq },
			);
		return prepared;
	}

	const api = createCdControlApi({
		tenant,
		now,
		store,
		cd,
		releaseReads: {
			cursorKey: createSecretKey(randomBytes(32)),
			async authenticate({ headers }) {
				const [, actor] =
					/^Bearer (reader|agent|outsider|foreigner)$/u.exec(
						headers.authorization ?? "",
					) ?? [];
				if (!actor) return;
				const principal: PrincipalRef =
					actor === "agent"
						? { kind: "agent", id: actor, delegatedBy: owner }
						: { kind: "user", id: actor };
				return {
					ctx: {
						tenant: actor === "foreigner" ? "another-tenant" : tenant,
						principal,
						now,
					},
					apps: actor === "outsider" ? ["unrelated"] : [...conditions.keys()],
				};
			},
			async details(subject, reader) {
				const condition = conditions.get(subject.app) ?? {};
				const target = targets.get(subject.releaseId);
				if (!target) return;
				const observedAt = now();
				return {
					assurance: "identical-bytes",
					pendingApprovals: 0,
					...(condition.closedWindow && {
						closedWindow: condition.closedWindow,
					}),
					...(condition.reasons && { reasons: condition.reasons }),
					nextActions: reader.principal.kind === "agent" ? [] : ["execute"],
					...((condition.healthy ||
						condition.unhealthy ||
						condition.liveRevision) && {
						observed: {
							targetId: target.id,
							revision: condition.liveRevision ?? target.revision,
							currentVersion: "2.4.0",
							previousVersion: "2.3.0",
							observedAt,
							exposure: { unit: "assignments", numerator: 1, denominator: 1 },
						},
						health: {
							state: condition.unhealthy ? "unhealthy" : "healthy",
							action: condition.unhealthy ? "halt" : "advance",
							reason: "HEALTHY",
							verdict: VerificationVerdict.PASS,
							healthyForMs: 600_000,
							latest: {
								tenant,
								targetId: target.id,
								stepId: "publish",
								revision: target.revision,
								source: "probe",
								windowStart: observedAt - 1000,
								windowEnd: observedAt,
								observedAt,
								numerator: 1,
								denominator: 1,
								unit: "assignments",
								evidence: "serving",
							},
						},
					}),
				};
			},
		},
	});
	const entry = createCdHttpEntry(async () => api, { operatorReads: "allow" });
	const server = createServer((req, res) => void entry(req, res));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = z.object({ port: z.number() }).parse(server.address());
	return {
		origin: `http://127.0.0.1:${port}`,
		observe: (app: string, condition: Condition) =>
			conditions.set(app, condition),
		accept,
		settle,
		interrupt,
		abandon,
		reject,
		async close() {
			server.closeAllConnections();
			server.close();
			await runtime.close();
			await rm(home, { recursive: true, force: true });
		},
	};
}
export type LineageWorld = Awaited<ReturnType<typeof openLineageWorld>>;
