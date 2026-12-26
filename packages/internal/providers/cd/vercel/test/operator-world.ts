import { createHash, createSecretKey, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
	VerificationVerdict,
} from "@hobo/cd-core";
import { releaseId } from "@hobo/cd-core/builds";
import {
	createPlanGeneration,
	inspectReleasePlan,
	type ReleasePlanInput,
} from "@hobo/cd-core/promotion";
import { releaseOperationId } from "@hobo/cd-core/reconcile";
import type {
	ReleaseActionIntent,
	ReleaseActionRole,
	ReleaseActionVerb,
} from "@hobo/cd-core/service";
import {
	type CdRuntime,
	composeCdHost,
	openCdRuntime,
} from "@hobo/cli/cd-platform";
import type { PrincipalRef } from "@hobo/core";
import { z } from "zod";
import { createCdHttpEntry, type DashboardReview } from "../src/index.js";

export const digest = (value: string): Digest =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;
export const csrf = "valid-csrf-test-token";
export const app = "shop";
export const version = "2.4.0";
export const predecessor = "2.3.0";
export const revision = digest("web 2.4.0");
export const proof = digest("published evidence");
export const verbs = [
	"inspect-source",
	"adopt",
	"propose",
	"approve",
	"reject",
	"execute",
	"pause",
	"resume",
	"retry",
	"recover",
	"resolve-uncertain",
] as const satisfies readonly ReleaseActionVerb[];

const proposer: PrincipalRef = { kind: "user", id: "proposer" };
export const principals = {
	proposer,
	reviewer: { kind: "user", id: "reviewer" },
	assistant: { kind: "agent", id: "assistant", delegatedBy: proposer },
	outsider: { kind: "user", id: "outsider" },
	foreigner: { kind: "user", id: "foreigner" },
} as const satisfies Record<string, PrincipalRef>;
export type Actor = keyof typeof principals;
const isActor = (value: string): value is Actor =>
	Object.hasOwn(principals, value);

function roleFor(verb: ReleaseActionVerb): ReleaseActionRole {
	switch (verb) {
		case "inspect-source":
		case "adopt":
		case "propose":
			return "proposal-agent";
		case "approve":
		case "reject":
			return "approver";
		case "resolve-uncertain":
		case "recover":
			return "incident-operator";
		default:
			return "executor";
	}
}
function stateFor(verb: ReleaseActionVerb) {
	switch (verb) {
		case "retry":
			return "retryable";
		case "resume":
			return "paused";
		case "resolve-uncertain":
			return "uncertain";
		default:
			return "ready";
	}
}

function reviewedPlan(tenant: string, now: number, expiresAt: number) {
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
	const target = {
		app,
		campId: "prod",
		account: "team-a",
		project: "shop",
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
		operation: "deploy",
		assurance: "identical-bytes",
		unit: "assignments",
		percentages: [100],
	} as const;
	const input: ReleasePlanInput = {
		release,
		generation: 0,
		expiresAt,
		currency: "USD",
		ceilingMinor: 4200,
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
				exposure: { unit: action.unit, percent: 100 },
				stepId: "publish",
				memberKey: "web",
				predecessorId: predecessor,
				stateVersion: "7",
				dependencyIds: [],
				costMinor: 4200,
				configDigest: proof,
				secretVersionDigests: [digest("secret version")],
				evidenceDigests: [proof],
				policyVersion: proof,
				compatibilityDigest: proof,
				probe: {
					tenant,
					target,
					revision: "cap-1",
					observedAt: now,
					expiresAt,
					actions: [action],
				},
			},
		],
	};
	const checked = inspectReleasePlan(input, {
		tenant,
		principal: proposer,
		now: () => now,
	});
	const assignment = checked.ok ? checked.value.assignments[0] : undefined;
	if (!checked.ok || !assignment) throw new Error("The plan was refused");
	return { input, plan: checked.value, targetId: assignment.targetId, release };
}

async function seedJournal(runtime: CdRuntime) {
	const { store } = runtime;
	const { tenant } = runtime.config;
	if (!store) throw new Error("The runtime has no journal");
	const now = runtime.ctx.now();
	const expiresAt = now + 600_000;
	const reviewed = reviewedPlan(tenant, now, expiresAt);
	const { plan, release, targetId } = reviewed;
	const { planDigest } = plan;
	const id = releaseId(release);
	const options = { tenant, actor: proposer };
	const appendRelease = (type: string, evidence: Digest, seq: number) =>
		store.append(
			CD_STREAMS.release(digest(JSON.stringify([tenant, app, version]))),
			[
				{
					type,
					data: toJson(
						ReleaseRecordedRecordSchema,
						create(ReleaseRecordedRecordSchema, {
							releaseId: id,
							release,
							recordedAt: new Date(now).toISOString(),
							recordedBy: proposer.id,
							bindings: [
								{
									key: "web",
									buildId: digest("build"),
									evidenceRefs: [evidence],
								},
							],
						}),
					),
				},
			],
			{ ...options, expectedSeq: seq },
		);
	await appendRelease(CD_EVENTS.ReleaseRecorded, proof, 0);
	const claim = await createPlanGeneration(store, tenant, app).claim(plan, {
		...options,
		principal: proposer,
		now: () => now,
	});
	if (!claim.accepted) throw new Error("The plan generation was refused");
	async function recordOperation(
		operationId: Digest,
		action: string,
		requestDigest: Digest,
		actor: PrincipalRef,
	) {
		const data = {
			operationId,
			planDigest,
			targetId,
			stepId: "publish",
			action,
			requestDigest,
			approvedGeneration: 0,
			fence: "1",
		};
		await store?.append(
			`cd-operation-${operationId}`,
			[
				{ type: "release.OperationIntent", data },
				{
					type: "release.OperationAccepted",
					data: { ...data, evidenceDigest: proof },
				},
			],
			{ tenant, actor, expectedSeq: 0 },
		);
	}
	const operationId = releaseOperationId({
		plan,
		targetId,
		stepId: "publish",
		action: "deploy",
	});
	await recordOperation(operationId, "deploy", proof, proposer);
	return {
		input: reviewed.input,
		ids: { releaseId: id, planDigest, targetId, operationId },
		expiresAt,
		recordOperation,
		attachEvidence: () =>
			appendRelease(
				CD_EVENTS.ReleaseEvidenceAttached,
				digest("later evidence"),
				1,
			),
		async audit() {
			const commands: {
				type: string;
				actor: PrincipalRef;
				operationId: string;
			}[] = [];
			for await (const { event } of store.readAll({ tenant }))
				if (
					event.type === "release.CommandClaimed" ||
					event.type === "release.CommandDecided"
				)
					commands.push({
						type: event.type,
						actor: event.actor,
						operationId: z.object({ operationId: z.string() }).parse(event.data)
							.operationId,
					});
			return commands;
		},
	};
}

type OperatorControl = {
	version: number;
	active: boolean;
	enabled: boolean;
	readOnly: boolean;
	refusal: "APPROVAL_REQUIRED" | undefined;
	hostileVersion: string | undefined;
	onWrite: () => void;
	evidenceDown: boolean;
	pendingApprovals: number;
	nextActions: ReleaseActionVerb[];
	currentVersion: string;
};
export type OperatorWorldOptions = Readonly<{
	governedProposals?: boolean;
	offerSelfApproval?: boolean;
	campId?: string;
}>;

export async function openOperatorWorld(options: OperatorWorldOptions = {}) {
	const home = await mkdtemp(join(tmpdir(), "hobo-operator-review-"));
	const server = createServer();
	const topology = join(home, "topology.json");
	if (options.campId !== undefined)
		await writeFile(
			topology,
			JSON.stringify({
				camps: [
					{
						campId: options.campId,
						yardId: "yard",
						provider: "hobo-application",
						envType: "staging",
					},
				],
			}),
		);
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: true,
		topologyFiles: options.campId === undefined ? [] : [topology],
	});
	if (!opened.ok) throw new Error("Runtime unavailable");
	const runtime = opened.value;
	const { tenant } = runtime.config;
	const journal = await seedJournal(runtime);
	const { ids, expiresAt } = journal;
	const { planDigest, targetId } = ids;
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = z.object({ port: z.number() }).parse(server.address());
	const origin = `http://127.0.0.1:${port}`;
	const control: OperatorControl = {
		version: 1,
		active: true,
		enabled: false,
		readOnly: false,
		refusal: undefined,
		hostileVersion: undefined,
		onWrite: () => undefined,
		evidenceDown: false,
		pendingApprovals: 0,
		nextActions: ["approve", "reject"],
		currentVersion: version,
	};
	const writes: {
		verb: ReleaseActionVerb;
		actor: PrincipalRef;
		operationId: Digest;
	}[] = [];
	const observed = () => ({
		targetId,
		revision,
		currentVersion: control.currentVersion,
		previousVersion: predecessor,
		observedAt: runtime.ctx.now(),
		exposure: { unit: "assignments" as const, numerator: 1, denominator: 1 },
	});
	async function perform(
		intent: ReleaseActionIntent,
		context: { principal: PrincipalRef },
	) {
		const { verb } = intent.request;
		writes.push({
			verb,
			actor: context.principal,
			operationId: intent.operationId,
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		if (verb === "execute" || verb === "recover" || verb === "retry")
			await journal.recordOperation(
				intent.operationId,
				verb,
				intent.requestDigest,
				context.principal,
			);
		if (verb === "propose") control.pendingApprovals = 1;
		if (verb === "approve") {
			control.pendingApprovals = 0;
			control.nextActions = ["execute"];
		}
		if (verb === "execute") control.nextActions = ["recover"];
		if (verb === "recover") {
			control.nextActions = ["inspect-source"];
			control.currentVersion = predecessor;
		}
		control.onWrite();
		return { ok: true as const, value: [proof] };
	}
	const host = await composeCdHost({
		runtime,
		holderId: "review",
		operators: {
			origin,
			requestsPerMinute: 600,
			cursorKey: createSecretKey(randomBytes(32)),
			reprice: async () => ({
				planDigest,
				costMinor: 4200,
				ceilingMinor: 4200,
				currency: "USD",
				reviewedCurrency: "USD",
			}),
			cutover: {
				async administer() {
					throw new Error("No release administration in this session");
				},
				async admitted({ subject }) {
					return (
						control.active &&
						subject.planDigest === planDigest &&
						subject.targetId === targetId &&
						subject.tenant === tenant
					);
				},
			},
			authenticate: async (credentials) => {
				const actor = credentials.value.replace(/^actor=/u, "");
				if (!control.active || !isActor(actor)) return;
				return {
					kind: "cookie",
					tenant: actor === "foreigner" ? "another-tenant" : tenant,
					principal: principals[actor],
					audience: "cd-operator",
					apps: [actor === "outsider" ? "unrelated" : app],
					verifyCsrf: async (value) => value === csrf,
				};
			},
			details: async () => {
				const current = observed();
				return {
					assurance: "identical-bytes",
					observed: current,
					health: {
						state: "healthy",
						action: "advance",
						reason: "HEALTHY",
						verdict: VerificationVerdict.PASS,
						healthyForMs: 600_000,
						latest: {
							tenant,
							targetId,
							stepId: "publish",
							revision,
							source: "probe",
							windowStart: current.observedAt - 1000,
							windowEnd: current.observedAt,
							observedAt: current.observedAt,
							numerator: 1,
							denominator: 1,
							unit: "assignments",
							evidence: "serving",
						},
					},
					pendingApprovals: control.pendingApprovals,
					nextActions: control.nextActions,
				};
			},
			bind: () => ({
				...(options.governedProposals
					? {
							proposals: {
								mayRead: async (subject, reader) =>
									reader.tenant === tenant && subject.app === app,
								snapshot: async () => ({
									current: journal.input,
									promotions: [proof],
									pendingApprovals: control.pendingApprovals,
									observed: {
										...observed(),
										revision: predecessor,
										currentVersion: predecessor,
									},
								}),
								evidence: async () => {
									if (control.evidenceDown)
										throw new Error("The evidence service is down");
									return {
										trusted: true,
										buildRequired: false,
										compatible: true,
										expiresAt,
									};
								},
							},
						}
					: undefined),
				role: async (_, scope) => roleFor(scope.verb),
				authorize: async () =>
					control.refusal
						? { allowed: false, reason: control.refusal }
						: { allowed: true, reason: "AUTHORIZED" },
				current: async (request) => ({
					tenant,
					app,
					subjectId: request.subjectId,
					version: control.version,
					generation: 0,
					targetId,
					stepId: "publish",
					planDigest,
					expiresAt,
					proposer,
					state: stateFor(request.verb),
					retrySafe: true,
				}),
				providerEvidence: async () => ({
					status: "accepted",
					evidenceDigest: proof,
				}),
				sources: { inspect: async () => ({ ok: true, value: [proof] }) },
				releases: { adopt: perform },
				decisions: { review: perform },
				controller: { dispatch: perform },
			}),
		},
	});
	const review: DashboardReview = async (session) => {
		const selection = {
			version: control.hostileVersion ?? version,
			members: [{ key: "web", revision }],
			targets: [
				{
					targetId,
					member: "web",
					destination: "prod",
					unit: "assignments" as const,
					percent: 100,
					recovery: "restore",
				},
			],
			evidenceRefs: [proof],
			costMinor: 4200,
			currency: "USD",
		};
		const base = {
			v: 1 as const,
			app,
			subjectId: ids.releaseId,
			expectedVersion: control.version,
		};
		const planVerbs = [
			...(session.principal.id === "proposer" && !options.offerSelfApproval
				? []
				: (["approve", "reject"] as const)),
			"execute",
			"pause",
			"resume",
			"retry",
			"recover",
		] as const;
		return {
			csrf,
			pending: [],
			choices: [
				{
					selection,
					command: {
						v: 1,
						app,
						verb: "inspect-source",
						subjectId: "source",
						params: { subscription: "store" },
					},
				},
				{
					selection,
					command: {
						...base,
						verb: "adopt",
						subjectId: "candidate",
						params: { candidateId: digest("candidate") },
					},
				},
				{
					selection,
					command: { ...base, verb: "propose", params: { targetId } },
				},
				...planVerbs.map((verb) => ({
					selection,
					command: { ...base, verb, params: { planDigest } },
				})),
				{
					selection,
					command: {
						...base,
						verb: "resolve-uncertain",
						subjectId: ids.operationId,
						params: { planDigest, evidenceDigest: proof, outcome: "accepted" },
					},
				},
				{
					selection,
					command: {
						...base,
						app: "foreign",
						verb: "execute",
						params: { planDigest },
					},
				},
			],
		};
	};
	const mount = createCdHttpEntry(async () => host, {
		operatorReview: review,
		operatorReads: "allow",
	});
	const readOnly = createCdHttpEntry(async () => host, {
		operatorReads: "allow",
	});
	const closed = createCdHttpEntry(async () => host, {
		operatorReview: review,
	});
	server.on(
		"request",
		(req, res) =>
			void (control.readOnly ? readOnly : control.enabled ? mount : closed)(
				req,
				res,
			),
	);
	return {
		origin,
		ids,
		control,
		writes,
		runtime,
		audit: journal.audit,
		attachEvidence: journal.attachEvidence,
		async close() {
			server.closeAllConnections();
			server.close();
			await runtime.close();
			await rm(home, { recursive: true, force: true });
		},
	};
}
export type OperatorWorld = Awaited<ReturnType<typeof openOperatorWorld>>;
