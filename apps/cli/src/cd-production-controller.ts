import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { create, toJsonString } from "@bufbuild/protobuf";
import {
	type CampId,
	type CdContext,
	type CredentialResolver,
	type Digest,
	ReasonRecordSchema,
	type ReconcilerId,
	type ReconcilerLease,
	ReleaseRecordSchema,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createReleaseAuthority,
	type ReleaseAuthorization,
	type ReleaseDispatch,
} from "@hobo/cd-core/authz";
import { canonicalJson } from "@hobo/cd-core/boundary";
import type { ReleaseCohort, ReleaseUpgradeInput } from "@hobo/cd-core/compose";
import { freightIdentity, releaseId } from "@hobo/cd-core/freight";
import {
	createPlanGeneration,
	evaluateReleaseCompatibility,
	inspectReleasePlan,
	planIdentity,
	type ReleasePlanInput,
	type ReviewedPlan,
} from "@hobo/cd-core/promotion";
import {
	createInProcessTransport,
	releaseOperationId,
} from "@hobo/cd-core/reconcile";
import {
	createReleaseController,
	type ReleaseControllerPorts,
	type ReleaseStepPolicy,
	releaseStepPolicyDigest,
} from "@hobo/cd-core/rollout";
import type {
	ReleaseActionIntent,
	ReleaseActionPorts,
	ReleaseActionSubject,
	ReleaseProposalReads,
	ReleaseReadDetails,
} from "@hobo/cd-core/service";
import { REQUEST_CANARY_DEFAULTS } from "@hobo/cd-core/verification";
import {
	clusterProfileInventory,
	parseClusterProfileImport,
} from "@hobo/cd-kube-fleet";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { createBoundedFetchTransport } from "@hobo-labs/core";
import {
	checkCdController,
	checkSignedNativeProof,
} from "./_generated/cue/controller/parse.js";
import type { ManagedRelease } from "./_generated/cue/controller/types.js";
import { appleBuildTarget } from "./cd-apple-build-adoption.js";
import { desktopTarget } from "./cd-desktop.js";
import {
	nativeConfigurationDigest,
	reviewNativeDestination,
} from "./cd-native-release-bindings.js";
import type { CdReleaseOperators } from "./cd-operators.js";
import { playVersionTarget } from "./cd-play-version-adoption.js";
import {
	activeProductionGrant,
	parseProductionGrants,
} from "./cd-production-authority.js";
import {
	enrollYard,
	reviewYard,
	yardDestination,
	yardHead,
	yardProvider,
} from "./cd-production-yard.js";
import {
	createReleaseCutover,
	type ReleaseCutover,
} from "./cd-release-cutover.js";
import {
	orderedReleaseInputs,
	releaseHealthSamples,
} from "./cd-release-graph.js";
import type { HostedBinding, HostedStep } from "./cd-release-host-adapters.js";
import { hostedConfigurationDigest } from "./cd-release-hosts.js";
import { stageReleaseApplication } from "./cd-release-sources.js";
import type { CdRuntime, CdRuntimeOptions } from "./cd-runtime.js";
import { isJsonObject } from "./json.js";
import { OwnerCredentialUnavailable } from "./owner-store-session.js";
import { createTrustRootVerifier, SIGNATURE_PREFIX } from "./trust-root.js";

export type ProductionProposalInventory = (
	subject: ReleaseActionSubject,
	ctx: CdContext,
) => Promise<
	| Readonly<{
			tenant: string;
			stateVersion: string;
			observed: NonNullable<ReleaseReadDetails["observed"]>;
			promotions: readonly Digest[];
	  }>
	| undefined
>;
type Actions = Pick<
	ReleaseActionPorts,
	| "current"
	| "authorize"
	| "providerEvidence"
	| "decisions"
	| "controller"
	| "proposals"
>;
export type ProductionController = Pick<
	CdReleaseOperators,
	"reprice" | "cutover" | "details"
> &
	Readonly<{
		app: string;
		runtime: Pick<
			CdRuntimeOptions,
			| "yardEnrollment"
			| "hostedRelease"
			| "nativeRelease"
			| "publishedUpdates"
			| "releaseContent"
			| "desktopTrust"
		>;
		credentialRefs?: readonly string[];
		awsCredentialRef?: string;
		awsCredentialScope?: string;
		bind(runtime: CdRuntime): Actions;
	}>;
type Backend = Pick<
	CdRuntime,
	| "cd"
	| "releaseRetention"
	| "config"
	| "ctx"
	| "store"
	| "nativeRelease"
	| "hostedRelease"
	| "productionYard"
	| "conductor"
>;

function unavailable(): never {
	throw new Error("Release authority unavailable");
}
function digest(value: string) {
	return parseDigest(value) ?? unavailable();
}
function deny(code: string) {
	return {
		ok: false as const,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message: "Release authority requirements were not satisfied",
				remediation:
					"Review the current release, destination and approval evidence",
			}),
		],
	};
}
function destination(input: ManagedRelease) {
	const { target, memberKey, credentialRef, deployId, selectionJson } = input;
	if (
		/^owner:\/\/HOBO_CD_(?:OPERATOR|RELEASE|SVID|SOURCE)/iu.test(credentialRef)
	)
		return unavailable();
	if (
		!!input.lambda !== (target.provider === "aws-lambda") ||
		!!input.worker !== (target.provider === "cloudflare") ||
		!!input.cluster !== (target.provider === "kubernetes")
	)
		return unavailable();
	if (target.provider === "google-play" || target.provider === "desktop") {
		if (
			target.environment !== "candidate" ||
			deployId ||
			!selectionJson ||
			!input.signedProof
		)
			return unavailable();
		const raw = parseBudgetPolicyDocumentJson(selectionJson);
		if (target.provider === "google-play") {
			const native = playVersionTarget.parse(raw);
			if (
				native.allowUpload ||
				native.account !== target.account ||
				native.packageName !== target.project ||
				native.track !== target.resourceId ||
				String(native.versionCode) !== input.revision ||
				native.credentialRef !== credentialRef
			)
				return unavailable();
			return {
				native,
				configDigest: nativeConfigurationDigest(native),
				operation: "assign" as const,
				type: "android" as const,
				subject: "content" as const,
			};
		}
		const native = desktopTarget.parse(raw);
		if (
			!native.policy ||
			native.policy.channel !== target.resourceId ||
			native.credentialRef !== credentialRef ||
			native.signTool ||
			native.policy.additionalRefs.length ||
			native.policy.rotation ||
			native.policy.threshold !== 1 ||
			native.policy.additionalKeys.length
		)
			return unavailable();
		return {
			native,
			configDigest: nativeConfigurationDigest(native),
			operation: "publish" as const,
			type: "desktop" as const,
			subject: "content" as const,
		};
	}
	if (input.signedProof) return unavailable();
	if (target.provider === "yard") return { ...yardDestination(input) };
	if (target.provider === "apple") {
		if (target.environment !== "candidate" || deployId || !selectionJson)
			return unavailable();
		const selection = appleBuildTarget.parse(
			parseBudgetPolicyDocumentJson(selectionJson),
		);
		if (
			selection.mode === "upload" ||
			selection.credentialRef !== credentialRef ||
			selection.buildId !== input.revision
		)
			return unavailable();
		const native = { type: "testflight-build" as const, selection };
		return {
			native,
			configDigest: nativeConfigurationDigest(native),
			operation: "assign" as const,
			type: "ios" as const,
			subject: "revision" as const,
		};
	}
	if (target.provider === "kubernetes" && input.cluster) {
		if (
			!selectionJson ||
			deployId ||
			target.environment !== "production" ||
			input.os !== "linux"
		)
			return unavailable();
		const wire = parseBudgetPolicyDocumentJson(selectionJson);
		if (!isJsonObject(wire)) return unavailable();
		const inventory = parseClusterProfileImport(wire);
		const { profileRef, ...config } = input.cluster;
		if (
			!/^owner:\/\/[A-Za-z0-9_-]{1,128}$/u.test(inventory.hub.credentialRef) ||
			/^owner:\/\/HOBO_CD_(?:OPERATOR|RELEASE|SVID|SOURCE)/iu.test(
				inventory.hub.credentialRef,
			) ||
			inventory.hub.credentialRef === credentialRef ||
			inventory.provider !== "kubernetes" ||
			config.previousImage === config.image ||
			![config.image, config.previousImage].every((image) =>
				/@sha256:[a-f0-9]{64}$/u.test(image),
			)
		)
			return unavailable();
		const change = {
			...config,
			campId: target.campId,
			clusterUid: target.account,
			namespace: target.project,
			uid: target.resourceId,
			resourceVersion: input.stateVersion,
		};
		const hosted: HostedBinding = {
			target,
			memberKey,
			provider: "kubernetes",
			change,
		};
		return {
			hosted,
			inventory,
			profileRef,
			configDigest: hostedConfigurationDigest(hosted),
			operation: "deploy" as const,
			type: "oci" as const,
			subject: "content" as const,
		};
	}
	if (selectionJson) return unavailable();
	const common = { target, memberKey, credentialRef };
	if (target.provider === "netlify") {
		if (
			(target.environment === "production") !== !!deployId ||
			(deployId && deployId !== input.revision)
		)
			return unavailable();
		const hosted: HostedBinding = {
			...common,
			provider: "netlify",
			alias: target.resourceId,
			...(deployId ? { deployId } : undefined),
		};
		return {
			hosted,
			configDigest: hostedConfigurationDigest(hosted),
			operation: deployId ? ("publish" as const) : ("stage" as const),
			type: "static" as const,
			subject: "content" as const,
		};
	}
	if (deployId || target.environment !== "production") return unavailable();
	if (target.provider === "cloudflare" && input.worker) {
		const { previous, candidate } = input.worker;
		if (
			candidate.versionId !== input.revision ||
			previous.versionId !== input.predecessorId ||
			previous.versionId === candidate.versionId ||
			previous.bindingsDigest !== candidate.bindingsDigest ||
			target.project !== target.resourceId
		)
			return unavailable();
		const worker = { accountId: target.account, scriptName: target.resourceId };
		const hosted: HostedBinding = {
			...common,
			provider: "cloudflare",
			previous: { ...worker, ...previous },
			candidate: { ...worker, ...candidate },
		};
		return {
			hosted,
			configDigest: hostedConfigurationDigest(hosted),
			operation: "shift" as const,
			type: "worker" as const,
			subject: "revision" as const,
		};
	}
	if (target.provider === "aws-lambda" && input.lambda) {
		const { imageUri, runtime, handler, digest: sum, ...limits } = input.lambda;
		if (
			input.os !== "linux" ||
			input.arch !== (limits.architecture === "arm64" ? "arm64" : "x64") ||
			!/^([1-9][0-9]*)$/u.test(input.revision) ||
			input.predecessorId === input.revision
		)
			return unavailable();
		const artifact =
			imageUri?.endsWith(`@${sum}`) && !runtime && !handler
				? { kind: "image" as const, digest: sum, imageUri }
				: !imageUri && runtime && handler
					? { kind: "zip" as const, digest: sum, runtime, handler }
					: unavailable();
		const hosted: HostedBinding = {
			target,
			memberKey,
			provider: "aws-lambda",
			version: input.revision,
			artifact,
			function: {
				...limits,
				credentialRef,
				account: target.account,
				region: target.project,
				name: target.resourceId,
				currency: input.currency,
				costCeilingMinor: input.ceilingMinor,
				estimatedCostMinor: input.costMinor,
			},
		};
		return {
			hosted,
			configDigest: hostedConfigurationDigest(hosted),
			operation: "shift" as const,
			type: imageUri ? ("oci" as const) : ("lambda" as const),
			subject: "content" as const,
		};
	}
	if (target.provider !== "vercel") return unavailable();
	const hosted: HostedBinding = {
		...common,
		provider: "vercel",
		domains: [target.resourceId],
	};
	return {
		hosted,
		configDigest: hostedConfigurationDigest(hosted),
		operation: "promote" as const,
		type: "staged" as const,
		subject: "revision" as const,
	};
}

function inspectStep(
	record: NonNullable<Awaited<ReturnType<Backend["cd"]["releases"]["get"]>>>,
	input: ManagedRelease,
	ctx: CdContext,
) {
	const {
		tenant,
		target,
		memberKey,
		stepId,
		predecessorId,
		stateVersion,
		observedAt,
		expiresAt,
		dependencies,
		costMinor,
		approvalScope,
		mediaType,
		os,
		arch,
	} = input;
	if (
		tenant !== ctx.tenant ||
		ctx.signal?.aborted ||
		ctx.now() >= expiresAt ||
		observedAt > ctx.now()
	)
		return unavailable();

	const member = record?.release?.members.find((m) => m.key === memberKey);
	const binding = record?.bindings.find((m) => m.key === memberKey);
	if (
		!record?.release ||
		!member ||
		record.withdrawal ||
		record.release.app !== target.app ||
		releaseId(record.release) !== input.releaseId ||
		!binding?.evidenceRefs.includes(input.sourceEvidence)
	)
		return unavailable();
	const provider = destination(input);
	const { configDigest, operation, type, subject } = provider;
	if (
		member.type !== type ||
		member.subject.case !== subject ||
		(member.subject.case === "revision" &&
			member.subject.value.id !== input.revision)
	)
		return unavailable();
	const compatibility = {
		tenant,
		target,
		stepId,
		predecessorId,
		stateVersion,
		dependencies,
		observedAt,
		expiresAt,
	};
	const scope = {
		target,
		stepId,
		predecessorId,
		stateVersion,
		dependencyIds: input.dependsOn ?? [],
	};
	const checked = evaluateReleaseCompatibility(scope, compatibility, ctx);
	if (!checked.ok) return unavailable();
	const unit =
		provider.native || input.cluster
			? ("assignments" as const)
			: ("requests" as const);
	const policyDigest = input.originHold
		? planIdentity([input.policyDigest, input.originHold])
		: digest(input.policyDigest);
	const policy: ReleaseStepPolicy = {
		required: input.required ?? true,
		independent: input.independent ?? false,
		revision: input.revision,
		source: input.healthSource,
		policyDigest: input.cluster
			? planIdentity([
					policyDigest,
					input.selectionJson,
					input.cluster.profileRef,
				])
			: policyDigest,
		health: input.canaryPercent
			? { ...REQUEST_CANARY_DEFAULTS, stableRevision: predecessorId }
			: {
					kind: "probe",
					unit,
					evidence:
						provider.native || operation === "stage" ? "available" : "serving",
					minSuccessBps: 10000,
					soakMs: 60000,
					maxAgeMs: 90000,
					maxGapMs: 90000,
					minSamples: 3,
				},
	};
	const action = {
		operation,
		mediaType,
		runtime: input.runtime,
		approvalScope,
		recovery: provider.native ? ("halt" as const) : ("restore" as const),
		assurance:
			subject === "revision"
				? ("provider-revision" as const)
				: ("identical-bytes" as const),
	};
	const assignment = {
		...scope,
		...action,
		memberKey,
		costMinor,
		configDigest,
		secretVersionDigests: [digest(input.secretVersion)],
		evidenceDigests: [digest(input.sourceEvidence)],
		policyVersion: releaseStepPolicyDigest(policy),
		compatibilityDigest: checked.value.compatibilityDigest,
		exposure: { unit, percent: input.canaryPercent ?? 100 },
		probe: {
			tenant,
			target,
			revision: input.capabilityRevision,
			observedAt,
			expiresAt,
			actions: [
				{
					...action,
					type,
					subject,
					os,
					arch,
					unit,
					percentages: [input.canaryPercent ?? 100],
				},
			],
		},
	};
	return { assignment, input, provider, policy, compatibility };
}

async function review(
	runtime: Backend,
	inputs: ManagedRelease[],
	ctx: CdContext,
) {
	const first = inputs[0] ?? unavailable();
	const {
		releaseId: id,
		generation,
		expiresAt,
		currency,
		ceilingMinor,
	} = first;
	const ledger = runtime.cd.releases;
	const record = await ledger.get(id, ctx);
	if (
		!record?.release ||
		record.withdrawal ||
		!(await ledger.isEligible(id, ctx))
	)
		return unavailable();
	const steps = [];
	for (const input of inputs) {
		const step = inspectStep(record, input, ctx);
		const yard =
			input.target.provider === "yard"
				? await reviewYard(runtime, input, yardDestination(input), ctx)
				: undefined;
		if (yard) step.assignment.configDigest = yard.configDigest;
		steps.push({ ...step, yard });
	}
	const inspect: ReleasePlanInput = {
		release: record.release,
		generation,
		expiresAt,
		currency,
		ceilingMinor,
		stepOrder: steps.map((s) => s.input.stepId),
		assignments: steps.map((s) => s.assignment),
	};
	const result = inspectReleasePlan(inspect, ctx);
	if (!result.ok) return unavailable();
	const plan = result.value;
	const nodes = [];
	for (const { input, provider, policy, compatibility, yard } of steps) {
		const step =
			plan.assignments.find((item) => item.stepId === input.stepId) ??
			unavailable();
		if (provider.native)
			reviewNativeDestination(
				provider.native,
				step,
				provider.type,
				provider.subject === "revision" ? input.revision : undefined,
			);
		const { stepId, operation, targetId, costMinor } = step;
		const reference = { plan, stepId, operation, targetId, costMinor };
		const operationId = releaseOperationId({ ...reference, action: operation });
		const key = steps.length === 1 ? plan.planDigest : operationId;
		const applied = yard && (await yardHead(runtime, yard, key, ctx));
		nodes.push({
			input,
			step,
			reference,
			provider,
			policy,
			compatibility,
			operationId,
			key,
			yard,
			applied,
		});
	}
	const primary = nodes[0] ?? unavailable();
	return { ...primary, nodes, plan, inspect };
}

type Review = Awaited<ReturnType<typeof review>>;
type NodeReview = Review["nodes"][number];
type Current = (ctx: CdContext) => Promise<Review>;
function select(r: Review, stepId: string) {
	const node = r.nodes.find((n) => n.step.stepId === stepId) ?? unavailable();
	return { ...r, ...node };
}
function forTarget(r: Review, cohort: ReleaseCohort) {
	return (
		r.nodes.find(
			(n) =>
				n.step.targetId === cohort.targetId &&
				n.step.operation === cohort.capability,
		) ?? unavailable()
	);
}
function scoped(
	command: ReleaseActionIntent,
	node: NodeReview,
): ReleaseActionIntent {
	const { stepId, targetId, operation } = node.step;
	return {
		...command,
		subject: { ...command.subject, stepId, targetId, operation },
	};
}
function priced(r: Review, ctx: CdContext) {
	let reserved = 0;
	for (const { input, step } of r.nodes) {
		const { quote } = input;
		if (
			ctx.now() >= quote.expiresAt ||
			quote.currency !== r.plan.currency ||
			quote.costMinor !== step.costMinor ||
			quote.reservedMinor < quote.costMinor
		)
			return false;
		reserved += quote.reservedMinor;
	}
	return (
		Number.isSafeInteger(reserved) &&
		reserved <= r.plan.ceilingMinor &&
		(r.nodes.length > 1 || (r.input.windowOpen && r.input.rollbackHeld))
	);
}

function cutover(
	runtime: Backend,
	current: Current,
	inputs: () => Promise<ManagedRelease[] | undefined>,
) {
	const tenant = runtime.ctx.tenant;
	async function live(cohort: ReleaseCohort, ctx: CdContext, review?: Review) {
		const { input, step } = forTarget(review ?? (await current(ctx)), cohort);
		const g = input.gate;
		if (
			!g ||
			cohort.tenant !== tenant ||
			cohort.app !== input.target.app ||
			cohort.targetId !== step.targetId ||
			cohort.capability !== step.operation ||
			g.expiresAt <= ctx.now() ||
			g.approvedAt > ctx.now()
		)
			return unavailable();
		return g;
	}
	const proofs: Pick<ReleaseUpgradeInput, "resolve" | "verifyNormalized"> = {
		async resolve(record) {
			const rows = await inputs();
			const first = rows?.[0];
			if (!rows || !first) return;
			const view = await runtime.cd.releases.get(first.releaseId, runtime.ctx);
			if (
				rows.some((n) => n.target.provider === "yard") &&
				!view?.bindings.some((b) => b.freightId === record.freightId)
			) {
				const entries = (
					await runtime.cd.releases.list(first.target.app, runtime.ctx)
				).filter(
					(e) =>
						e.release &&
						!e.withdrawal &&
						e.bindings.some((b) => b.freightId === record.freightId),
				);
				const [prior] = entries;
				const links = prior?.bindings.filter(
					(b) => b.freightId === record.freightId,
				);
				const proof = links?.[0]?.evidenceRefs.find((v) => parseDigest(v));
				if (
					!prior?.release ||
					entries.length !== 1 ||
					links?.length !== 1 ||
					!links[0] ||
					!proof ||
					!(await runtime.cd.releases.isEligible(prior.releaseId, runtime.ctx))
				)
					return;
				return {
					release: toJsonString(ReleaseRecordSchema, prior.release),
					memberKey: links[0].key,
					evidenceDigest: digest(proof),
				};
			}
			const matches = view?.bindings.filter(
				(b) => b.freightId === record.freightId,
			);
			if (!view?.release || matches?.length !== 1) return;
			const link = matches[0];
			const node = rows.find(
				(n) =>
					n.memberKey === link?.key &&
					link.evidenceRefs.includes(n.sourceEvidence),
			);
			if (!link || !node) return;
			return {
				release: toJsonString(ReleaseRecordSchema, view.release),
				memberKey: link.key,
				evidenceDigest: digest(node.sourceEvidence),
			};
		},
		async verifyNormalized(release, key, manifest) {
			const staged = await stageReleaseApplication(
				runtime,
				releaseId(release),
				key,
			);
			if (!staged.ok) return false;
			return (
				freightIdentity(manifest).freightId === staged.value.binding.freightId
			);
		},
	};
	return createReleaseCutover(tenant, runtime.store, {
		...proofs,
		async administrator(change, ctx) {
			return (
				ctx.principal.kind === "user" &&
				!ctx.principal.delegatedBy &&
				(await live(change.cohort, ctx)).administrator === ctx.principal.id
			);
		},
		async changeAuthority(change, ctx) {
			const g = await live(change.cohort, ctx);
			const c = g.change;
			if (
				!c ||
				g.administrator !== ctx.principal.id ||
				g.version !== change.expectedVersion ||
				change.mode !== c.mode ||
				change.approval !== c.approval ||
				change.comparison !== c.comparison
			)
				return;
			return {
				...c,
				approver: digest(c.approver),
				proposer: digest(c.proposer),
			};
		},
		async snapshot(cohort, ctx, legacy) {
			const r = await current(ctx);
			const g = await live(cohort, ctx, r);
			const { camps } = legacy;
			let priorCamps = camps;
			for (const { yard, applied } of r.nodes) {
				if (!yard || !applied) continue;
				const head = priorCamps.find((c) => c.campId === yard.campId);
				if (
					!head ||
					head.setId !== applied.setId ||
					head.freightId !== yard.freightId
				)
					return unavailable();
				const { base } = yard;
				priorCamps = base
					? priorCamps.map((c) =>
							c === head
								? {
										campId: base.campId,
										setId: base.setId,
										freightId: base.freightId,
									}
								: c,
						)
					: priorCamps.filter((c) => c !== head);
			}
			if (planIdentity({ ...legacy, camps: priorCamps }) !== g.legacyDigest)
				return unavailable();
			return {
				tenant,
				targetId: cohort.targetId,
				legacy,
				priorCamps,
				generation: g.generation,
				revision: planIdentity(g.expectedRevision),
				observed: planIdentity(g.observedRevision),
				approvals: digest(g.approvals),
				retention: digest(g.retention),
				recovery: digest(g.recovery),
				credentialsReady: g.credentialsReady,
				allowed: g.allowed,
				writers: g.writers,
				drained: g.writers.every((w) => w.drained),
			};
		},
		async worker(command, ctx) {
			const r = select(await current(ctx), command.subject.stepId);
			const { gate } = r.input;
			if (
				!gate ||
				command.subject.planDigest !== r.plan.planDigest ||
				command.subject.generation !== r.plan.generation ||
				command.subject.targetId !== r.step.targetId ||
				command.subject.operation !== r.step.operation
			)
				return;
			return gate;
		},
	});
}
const reviewStream = (p: ReviewedPlan) =>
	`cd-release-controller-${p.planDigest}`;
async function reviewed(runtime: Backend, p: ReviewedPlan) {
	let version = 0;
	let proposer: CdContext["principal"] | undefined;
	let decision: "approved" | "rejected" | undefined;
	for await (const event of runtime.store.read(reviewStream(p))) {
		if (event.tenant !== p.tenant || event.v !== 1 || event.seq !== ++version)
			return unavailable();
		if (version === 1 && event.type === "release.PlanProposed")
			proposer = event.actor;
		else if (version === 2 && event.type === "release.PlanApproved")
			decision = "approved";
		else if (version === 2 && event.type === "release.PlanRejected")
			decision = "rejected";
		else return unavailable();
	}
	return { version, proposer, decision };
}

async function granted(
	credentials: CredentialResolver,
	tenant: string,
	app: string,
	actor: CdContext["principal"],
	action: string,
	now: number,
) {
	if (actor.kind !== "user" || actor.delegatedBy) return false;
	const token = (
		await credentials.resolve("owner://HOBO_CD_OPERATOR_HOST", "cd-operator")
	).token;
	const grants = token && parseProductionGrants(token, tenant)?.grants;
	if (!grants) return false;
	const role =
		action === "propose"
			? "proposal-agent"
			: action === "approve"
				? "approver"
				: action === "execute"
					? "executor"
					: action === "recover"
						? "incident-operator"
						: undefined;
	return (
		!!role &&
		grants.some(
			(g) =>
				g.role === role &&
				g.actor === actor.id &&
				g.apps.includes(app) &&
				activeProductionGrant(g, now),
		)
	);
}
async function acceptedPlan(runtime: Backend, plan: ReviewedPlan) {
	const stream = `cd-release-generation-${sha256Digest(Buffer.from(canonicalJson([plan.tenant, plan.app])))}`;
	let head = 0;
	let accepted = false;
	for await (const e of runtime.store.read(stream)) {
		if (
			e.tenant !== plan.tenant ||
			e.type !== "release.PlanAccepted" ||
			e.v !== 1 ||
			e.seq !== ++head ||
			!isJsonObject(e.data)
		)
			return false;
		accepted =
			e.data.planDigest === plan.planDigest &&
			e.data.releaseId === plan.releaseId &&
			e.data.generation === head &&
			isDeepStrictEqual(e.data.plan, plan);
	}
	return accepted && head === plan.generation + 1;
}
function same(r: Review, plan: ReviewedPlan) {
	if (!isDeepStrictEqual(r.plan, plan)) return unavailable();
	return r;
}
function currentEvidence(current: Current): ReleaseProposalReads["evidence"] {
	return async (plan, step, ctx) => {
		const r = select(same(await current(ctx), plan), step.stepId);
		if (!isDeepStrictEqual(step, r.step)) return unavailable();
		return {
			trusted: true,
			compatible: true,
			buildRequired: false,
			expiresAt: r.plan.expiresAt,
		};
	};
}
function controllerAuthority(
	runtime: Backend,
	credentials: CredentialResolver,
	current: Current,
) {
	return createReleaseAuthority({
		...runtime.cd.scope.base,
		authorizer: runtime.cd.authorizer,
		async role(principal, scope) {
			if (
				await granted(
					credentials,
					scope.tenant,
					scope.app,
					principal,
					scope.action,
					runtime.ctx.now(),
				)
			)
				return scope.action === "propose" ? "proposal-only" : "operator";
			return;
		},
		async refresh(plan, ctx) {
			return same(await current(ctx), plan).inspect;
		},
		evidence: currentEvidence(current),
	});
}
function report(r: NodeReview) {
	return releaseHealthSamples(r.input, r.step, r.policy, r.operationId);
}
function validCamp(value: string, step: HostedStep): value is CampId {
	return value === step.target.campId && !!value;
}
function controllerId(value: string): value is ReconcilerId {
	return value === "cd-release-controller";
}

export async function openProductionController(
	home: string,
	tenant: string,
	credentials: CredentialResolver,
	inventory?: ProductionProposalInventory,
): Promise<ProductionController | undefined> {
	async function read() {
		const token = (
			await credentials.resolve(
				"owner://HOBO_CD_RELEASE_CONTROLLER",
				"cd-controller",
			)
		).token;
		if (!token || Buffer.byteLength(token) > 1048576) return unavailable();
		const parsed = checkCdController(parseBudgetPolicyDocumentJson(token));
		if (!parsed.ok || parsed.value.v !== 1 || parsed.value.tenant !== tenant)
			return unavailable();
		return orderedReleaseInputs(parsed.value);
	}
	const initialRows = await read().catch((error) => {
		if (
			error instanceof OwnerCredentialUnavailable &&
			error.reason === "not-in-store"
		)
			return;
		return unavailable();
	});
	if (!initialRows) return;
	const targets = initialRows.map((input) => ({
		input,
		provider: destination(input),
	}));
	const app = initialRows[0]?.target.app ?? unavailable();
	const yards = initialRows.filter((t) => t.target.provider === "yard");
	if (
		yards.some((t) => yardDestination(t).yard.restoreSetId) &&
		(yards.length !== targets.length ||
			yards.some((t) => !yardDestination(t).yard.restoreSetId))
	)
		return unavailable();
	const enrollment = yards.length ? enrollYard(home, yards) : undefined;
	await enrollment?.verify();
	const refs = new Set(initialRows.map((row) => row.credentialRef));
	if (
		targets.some(
			(t) =>
				t.provider.inventory &&
				refs.has(t.provider.inventory.hub.credentialRef),
		)
	)
		return unavailable();
	const apple = targets.find(
		(t) => t.provider.native?.type === "testflight-build",
	);
	const desktop = targets.find(
		(t) => t.provider.native?.type === "desktop-feed",
	);
	const aws = targets.find(
		(t) => t.input.target.provider === "aws-lambda",
	)?.input;
	const hasPlay = targets.some(
		(t) => t.provider.native?.type === "google-play",
	);
	const hasHosted = targets.some((t) => t.provider.hosted);
	const hasNative = targets.some((t) => t.provider.native);
	const hasCluster = targets.some((t) => t.provider.inventory);

	async function proof(input: ManagedRelease, now: number) {
		const attestation = input.signedProof ?? unavailable();
		const envelope = checkSignedNativeProof(
			parseBudgetPolicyDocumentJson(attestation.payload),
		);
		if (!envelope.ok) return unavailable();
		const p = envelope.value;
		const provider = destination(input);
		const target = provider.native;
		if (
			!target ||
			p.tenant !== tenant ||
			p.releaseId !== input.releaseId ||
			p.memberKey !== input.memberKey ||
			p.credentialRef !== input.credentialRef ||
			p.configuration !== provider.configDigest ||
			p.sourceEvidence !== input.sourceEvidence ||
			p.verifiedAt > now ||
			p.expiresAt <= now ||
			p.expiresAt < input.expiresAt
		)
			return unavailable();
		if (
			target.type === "google-play" &&
			(p.platformSigner !== target.uploadCertificate ||
				p.payload !== target.payload)
		)
			return unavailable();
		if (
			target.type === "desktop-feed" &&
			target.policy?.platformSigner !== p.platformSigner
		)
			return unavailable();
		const publicKeyPem = (
			await credentials.resolve(
				"owner://HOBO_CD_RELEASE_PRODUCER_KEY",
				"cd-release-proof",
			)
		).token;
		if (
			!publicKeyPem?.startsWith("-----BEGIN PUBLIC KEY-----") ||
			publicKeyPem.length > 512
		)
			return unavailable();
		const verifier = createTrustRootVerifier([
			{ id: "native-publisher", publicKeyPem },
		]);
		const evidenceDigest = planIdentity(["hobo.native-proof/v1", p]);
		if (
			verifier.verify({
				providerId: input.target.provider,
				productDefinitionId: "hobo.native-proof/v1",
				signature: SIGNATURE_PREFIX + attestation.signature,
				evidenceDigest,
			}) !== "valid"
		)
			return unavailable();
		return { p, evidenceDigest };
	}
	for (const row of initialRows)
		if (row.signedProof) await proof(row, Date.now());
	let host: Backend | undefined;
	let gate: ReleaseCutover | undefined;
	const backend = () => host ?? unavailable();
	const current: Current = async (ctx) => {
		if (ctx.tenant !== tenant || ctx.signal?.aborted) return unavailable();
		const rows = await read();
		if (!rows || rows.length !== initialRows.length) return unavailable();
		for (const row of rows) {
			const initial = initialRows.find((item) => item.stepId === row.stepId);
			if (
				!initial ||
				row.credentialRef !== initial.credentialRef ||
				!isDeepStrictEqual(row.target, initial.target) ||
				(initial.cluster &&
					(initial.selectionJson !== row.selectionJson ||
						initial.cluster.profileRef !== row.cluster?.profileRef)) ||
				((initial.target.provider === "apple" ||
					initial.target.provider === "yard") &&
					row.selectionJson !== initial.selectionJson)
			)
				return unavailable();
			if (row.signedProof) await proof(row, ctx.now());
		}
		return review(backend(), rows, ctx);
	};
	const holderId = randomUUID();
	let advancing = false;
	const active = new WeakMap<
		CdContext,
		{ command: ReleaseActionIntent; leases: Map<string, ReconcilerLease> }
	>();
	const authority = () => controllerAuthority(backend(), credentials, current);
	const transport = () =>
		createInProcessTransport({
			...backend().cd.scope.base,
			desired: backend().cd.desired,
		});
	async function live(ctx: CdContext) {
		const r = await current(ctx);
		const transaction = active.get(ctx);
		if (
			!transaction ||
			transaction.command.subject.planDigest !== r.plan.planDigest ||
			!priced(r, ctx) ||
			!(await acceptedPlan(backend(), r.plan))
		)
			return unavailable();
		return r;
	}
	async function admitted(r: Review, ctx: CdContext) {
		const transaction = active.get(ctx);
		return (
			!!transaction &&
			r.input.windowOpen &&
			r.input.rollbackHeld &&
			!!(await gate?.admitted(scoped(transaction.command, r), ctx))
		);
	}
	async function running(step: HostedStep, ctx: CdContext) {
		const r = select(await live(ctx), step.stepId);
		if (!isDeepStrictEqual(r.step, step) || !(await admitted(r, ctx)))
			return unavailable();
		return r;
	}
	async function holds(
		lease: ReconcilerLease,
		step: HostedStep,
		ctx: CdContext,
	) {
		const t = active.get(ctx);
		if (
			!t ||
			t.leases.get(step.target.campId) !== lease ||
			lease.expiresAtMs <= ctx.now() ||
			lease.campId !== step.target.campId
		)
			return false;
		await running(step, ctx);
		const renewal = await transport().renew(lease);
		return renewal.ok && renewal.value.fence === lease.fence;
	}
	async function authorized(request: ReleaseDispatch, ctx: CdContext) {
		const t = active.get(ctx);
		const step = request.plan.assignments.find(
			(a) => a.stepId === request.stepId,
		);
		const lease = step && t?.leases.get(step.target.campId);
		if (
			!step ||
			!lease ||
			request.action !== "execute" ||
			!(await holds(lease, step, ctx))
		)
			return unavailable();
		const selected = select(
			same(await current(ctx), request.plan),
			step.stepId,
		);
		const action = selected.yard?.restore ? "recover" : "execute";
		if (t?.command.request.verb !== action) return unavailable();
		return authority().authorize({ ...request, action }, ctx);
	}
	const ports: Omit<
		ReleaseControllerPorts,
		"tenant" | "store" | "provider" | "observe"
	> = {
		async current(plan, ctx) {
			return !!same(await live(ctx), plan);
		},
		async dispatch(request, ctx) {
			return (await authorized(request, ctx)).allowed;
		},
		async inspect(step, ctx) {
			const r = select(await live(ctx), step.stepId);
			if (!isDeepStrictEqual(r.step, step)) return unavailable();
			const { input, compatibility } = r;
			return {
				originReleaseId: input.releaseId,
				windowOpen: await admitted(r, ctx),
				rollbackHeld: input.rollbackHeld,
				reservedMinor: input.quote.reservedMinor,
				compatibility,
			};
		},
		async lease(step, ctx) {
			await running(step, ctx);
			const t = active.get(ctx);
			const { campId } = step.target;
			const reconcilerId = "cd-release-controller";
			if (!t || !validCamp(campId, step) || !controllerId(reconcilerId))
				return unavailable();
			const existing = t.leases.get(campId);
			if (existing) {
				if (!(await holds(existing, step, ctx))) return unavailable();
				return existing;
			}
			const claimed = await transport().claim({
				reconcilerId,
				campId,
				holderId,
				ttlMs: 60000,
			});
			if (!claimed.ok) return unavailable();
			t.leases.set(campId, claimed.value);
			return claimed.value;
		},
		holds,
	};
	const runtime: ProductionController["runtime"] = {
		...(enrollment && { yardEnrollment: enrollment }),
		...(hasNative
			? {
					...(desktop
						? {
								desktopTrust: {
									tenant,
									now: Date.now,
									async read(claim) {
										const input =
											(await read())?.find(
												(row) => row.stepId === desktop.input.stepId,
											) ?? unavailable();
										const { p } = await proof(input, Date.now());
										if (
											claim.signal.aborted ||
											claim.tenant !== tenant ||
											claim.release.digest !== p.payload ||
											claim.release.platformSigner !== p.platformSigner ||
											claim.release.app !== input.target.app ||
											claim.owner !==
												JSON.stringify([
													tenant,
													input.target.campId,
													input.target.app,
												])
										)
											return unavailable();
										const staged = await stageReleaseApplication(
											backend(),
											input.releaseId,
											input.memberKey,
										);
										if (
											!staged.ok ||
											sha256Digest(staged.value.application.entry) !== p.payload
										)
											return unavailable();
										return {
											tenant,
											platformSigner: p.platformSigner,
											revoked: false,
											revokedKeys: [],
											assurance: {
												level: "producer-verified",
												digest: p.payload,
												verifiedAt: p.verifiedAt,
												expiresAt: p.expiresAt,
												provenance: { signerIdentity: p.signerIdentity },
											},
											retention: { digest: p.payload, digests: [p.payload] },
										};
									},
								},
							}
						: undefined),
					nativeRelease: {
						authority: ports,
						async destination(step, ctx) {
							return (
								(await running(step, ctx)).provider.native ?? unavailable()
							);
						},
						async read(step, id, ctx) {
							const r = await running(step, ctx);
							const observation = r.input.observation;
							const health = report(r);
							if (
								!observation ||
								observation.operationId !== id ||
								id !== r.operationId ||
								observation.revision !== r.policy.revision
							)
								return;
							return {
								tenant,
								targetId: step.targetId,
								operationId: id,
								requestDigest: step.configDigest,
								revision: observation.revision,
								observedAt: observation.observedAt,
								evidenceDigest: digest(observation.evidenceDigest),
								state: observation.state ?? "available",
								health,
							};
						},
						...(hasPlay
							? {
									play: {
										async authorize(selection, ctx) {
											const graph = await current(ctx);
											const r = select(
												graph,
												graph.nodes.find(
													(n) => n.provider.native?.type === "google-play",
												)?.step.stepId ?? unavailable(),
											);
											return (
												isDeepStrictEqual(r.provider.native, selection) &&
												!!(await running(r.step, ctx))
											);
										},
										async verifySignedAab(bytes, ctx) {
											const graph = await current(ctx);
											const r = select(
												graph,
												graph.nodes.find(
													(n) => n.provider.native?.type === "google-play",
												)?.step.stepId ?? unavailable(),
											);
											const t = r.provider.native;
											if (t?.type !== "google-play") return;
											const { p, evidenceDigest } = await proof(
												r.input,
												ctx.now(),
											);
											if (sha256Digest(bytes) !== p.payload) return;
											return {
												level: "producer-verified",
												digest: digest(p.payload),
												evidenceDigest,
												expiresAt: p.expiresAt,
												packageName: t.packageName,
												versionCode: t.versionCode,
												uploadCertificate: digest(t.uploadCertificate),
											};
										},
									},
								}
							: undefined),
						...(apple?.provider.native?.type === "testflight-build"
							? {
									apple: {
										identity: {
											tenant,
											camp: apple.input.target.campId,
											issuerId: apple.provider.native.selection.issuerId,
											teamId: apple.provider.native.selection.teamId,
											appId: apple.provider.native.selection.appId,
											credentialRef: apple.input.credentialRef,
										},
										async verifyIpa() {
											return undefined;
										},
									},
								}
							: undefined),
					},
				}
			: undefined),
		...(hasHosted
			? {
					hostedRelease: {
						fetchImpl: globalThis.fetch,
						...(hasCluster
							? {
									profiles: {
										async access(camp, ctx) {
											const graph = await current(ctx);
											const r = select(
												graph,
												graph.nodes.find(
													(n) =>
														n.input.cluster && n.step.target.campId === camp,
												)?.step.stepId ?? unavailable(),
											);
											if (
												!r.provider.inventory ||
												r.step.target.campId !== camp ||
												!r.provider.profileRef ||
												!r.input.cluster
											)
												return unavailable();
											await running(r.step, ctx);
											const hub = r.provider.inventory.hub;
											const inventory = clusterProfileInventory({
												config: r.provider.inventory,
												http: createBoundedFetchTransport({
													fetchImpl: globalThis.fetch,
												}),
												now: ctx.now,
												credentials: {
													async resolve(ref, scope) {
														ctx.signal?.throwIfAborted();
														if (ref === hub.credentialRef)
															return credentials.resolve(ref, scope);
														if (ref !== r.provider.profileRef)
															return unavailable();
														return credentials.resolve(
															r.input.credentialRef,
															scope,
														);
													},
												},
											});
											await inventory.list();
											const result = await inventory.access(camp, ctx);
											if (result.server !== r.input.cluster.server)
												return unavailable();
											await running(r.step, ctx);
											return result;
										},
									},
								}
							: undefined),
						async binding(step, ctx) {
							return (
								(await running(step, ctx)).provider.hosted ?? unavailable()
							);
						},
						async authorized(request, operation, _observe, ctx) {
							const r = select(
								same(await current(ctx), request.plan),
								request.stepId,
							);
							if (
								operation.operationId !== r.operationId ||
								operation.fence !==
									active.get(ctx)?.leases.get(r.step.target.campId)?.fence
							)
								return unavailable();
							return authorized(request, ctx);
						},
						async reservedMinor(step, ctx) {
							return (await running(step, ctx)).input.quote.reservedMinor;
						},
						async probe(receipt, _http, ctx) {
							const node = (await current(ctx)).nodes.find(
								(n) => n.operationId === receipt.operationId,
							);
							return node && node.policy.revision === receipt.observedVersion
								? report(node)
								: [];
						},
					},
				}
			: undefined),
	};
	function bind(instance: CdRuntime): Actions {
		if (
			host ||
			instance.ctx.tenant !== tenant ||
			instance.config.tenant !== tenant ||
			instance.config.simulate ||
			instance.productionYard?.enrollment !== enrollment ||
			instance.cd.scope.base.store !== instance.store
		)
			return unavailable();
		host = instance;
		gate = cutover(instance, current, read);
		async function subject(ctx: CdContext): Promise<ReleaseActionSubject> {
			const r = await current(ctx);
			const history = await reviewed(instance, r.plan);
			const { plan, step } = r;
			return {
				tenant,
				app: plan.app,
				subjectId: plan.releaseId,
				version: history.version,
				generation: plan.generation,
				targetId: step.targetId,
				stepId: step.stepId,
				operation: step.operation,
				planDigest: plan.planDigest,
				expiresAt: plan.expiresAt,
				...(history.proposer ? { proposer: history.proposer } : undefined),
				state: "ready",
			};
		}
		async function check(command: ReleaseActionIntent, ctx: CdContext) {
			const r = await current(ctx);
			if (
				!isDeepStrictEqual(await subject(ctx), command.subject) ||
				command.subject.planDigest !== r.plan.planDigest
			)
				return unavailable();
			return r;
		}
		const proposals: ReleaseProposalReads | undefined = inventory
			? {
					async mayRead(expected, ctx) {
						return (
							expected.tenant === tenant &&
							ctx.tenant === tenant &&
							expected.version === 0 &&
							(await granted(
								credentials,
								tenant,
								expected.app,
								ctx.principal,
								"propose",
								ctx.now(),
							)) &&
							isDeepStrictEqual(await subject(ctx), expected)
						);
					},
					async snapshot(expected, ctx) {
						const state = await inventory(expected, ctx);
						if (!state || state.tenant !== tenant) return;
						const live = await current(ctx);
						if (
							live.plan.planDigest !== expected.planDigest ||
							state.stateVersion !== live.step.stateVersion ||
							state.observed.targetId !== live.step.targetId
						)
							return;
						const history = await reviewed(instance, live.plan);
						if (history.version !== expected.version || history.decision)
							return;
						return {
							current: live.inspect,
							pendingApprovals: 0,
							observed: state.observed,
							promotions: state.promotions,
						};
					},
					evidence: currentEvidence(current),
				}
			: undefined;
		return {
			...(proposals ? { proposals } : undefined),
			async current(request, ctx) {
				const result = await subject(ctx).catch(() => undefined);
				if (
					result?.app === request.app &&
					result.subjectId === request.subjectId
				)
					return result;
				return;
			},
			async authorize(request, expected, ctx) {
				const r = await current(ctx);
				const { decision, version } = await reviewed(instance, r.plan);
				if (
					expected.planDigest !== r.plan.planDigest ||
					expected.version !== version ||
					expected.app !== r.plan.app ||
					request.subjectId !== r.plan.releaseId ||
					decision === "rejected"
				)
					return { allowed: false, reason: "STALE_PLAN" };
				if (
					request.verb === "propose"
						? version === 0
						: request.verb === "approve" || request.verb === "reject"
							? version === 1
							: request.verb === (r.yard?.restore ? "recover" : "execute") &&
								decision === "approved" &&
								priced(r, ctx)
				)
					return { allowed: true, reason: "AUTHORIZED" };
				return { allowed: false, reason: "APPROVAL_REQUIRED" };
			},
			async providerEvidence() {
				return { status: "unknown" };
			},
			decisions: {
				async review(command, ctx) {
					const r = await check(command, ctx);
					const verb = command.request.verb;
					if (verb !== "propose" && verb !== "approve" && verb !== "reject")
						return deny("REVOKED");
					const version = verb === "propose" ? 0 : 1;
					if (command.subject.version !== version) return deny("STALE_PLAN");
					const type =
						verb === "propose"
							? "release.PlanProposed"
							: verb === "approve"
								? "release.PlanApproved"
								: "release.PlanRejected";
					const evidence: Digest[] = [r.plan.planDigest, r.step.targetId];
					if (verb !== "reject") {
						const policy = authority();
						for (const node of r.nodes) {
							const input: ReleaseAuthorization = {
								...node.reference,
								action: verb,
								...(r.yard?.restore && { purpose: "recover" }),
							};
							const auth = await policy.authorize(input, ctx);
							if (!auth.allowed) return deny(auth.reason);
							evidence.push(auth.decisionId);
						}
					} else if (
						!(await granted(
							credentials,
							tenant,
							r.plan.app,
							ctx.principal,
							"approve",
							ctx.now(),
						))
					)
						return deny("REVOKED");
					ctx.signal?.throwIfAborted();
					const saved = await instance.store.append(
						reviewStream(r.plan),
						[
							{
								type,
								data: {
									plan: r.plan,
									planDigest: r.plan.planDigest,
									releaseId: r.plan.releaseId,
									operationId: command.operationId,
									requestDigest: command.requestDigest,
								},
							},
						],
						{ actor: ctx.principal, tenant, expectedSeq: version },
					);
					return saved.appended.length === 1
						? { ok: true, value: evidence }
						: deny("CONFLICT");
				},
			},
			controller: {
				async dispatch(command, ctx) {
					if (
						(command.request.verb !== "execute" &&
							command.request.verb !== "recover") ||
						active.has(ctx)
					)
						return deny("REVOKED");
					const r = await check(command, ctx);
					const { plan } = r;
					if (
						command.request.verb !== (r.yard?.restore ? "recover" : "execute")
					)
						return deny("REVOKED");
					if (
						!priced(r, ctx) ||
						(await reviewed(instance, plan)).decision !== "approved" ||
						!(await gate?.admitted(command, ctx))
					)
						return deny("APPROVAL_REQUIRED");
					const policy = authority();
					const decisions: Digest[] = [];
					for (const node of r.nodes) {
						const auth = await policy.authorize(
							{ ...node.reference, action: command.request.verb },
							ctx,
						);
						if (!auth.allowed) return deny(auth.reason);
						decisions.push(auth.decisionId);
					}
					const ordinary = hasHosted
						? instance.hostedRelease?.(plan)
						: undefined;
					if (
						(hasHosted && !ordinary) ||
						(hasNative && !instance.nativeRelease)
					)
						return deny("UNSUPPORTED");
					const generation = createPlanGeneration(
						instance.store,
						tenant,
						plan.app,
					);
					const accepted = await generation.claim(plan, ctx);
					if (
						accepted.generation !== plan.generation + 1 ||
						(!accepted.accepted && !(await acceptedPlan(instance, plan)))
					)
						return deny("CONFLICT");
					const policies = new Map(
						r.nodes.map((n) => [n.step.stepId, n.policy] as const),
					);
					if (advancing) return deny("CONFLICT");
					advancing = true;
					const leases = new Map<string, ReconcilerLease>();
					active.set(ctx, { command, leases });
					try {
						const hosted:
							| Pick<ReleaseControllerPorts, "provider" | "observe">
							| undefined = enrollment
							? {
									provider(step) {
										const node = select(r, step.stepId);
										if (!node.yard)
											return ordinary?.provider(step) ?? unavailable();
										return yardProvider(
											instance,
											node.yard,
											node.key,
											{
												operationId: node.operationId,
												configDigest: step.configDigest,
											},
											async (ref, c) => {
												if (ref.fence !== leases.get(step.target.campId)?.fence)
													return unavailable();
												const approved = await authorized(
													{ ...node.reference, action: "execute" },
													c,
												);
												if (!approved.allowed) return unavailable();
												const { input } = select(
													same(await current(c), plan),
													step.stepId,
												);
												return !!(input.history || input.observation);
											},
										);
									},
									async observe(step, c) {
										const node = select(r, step.stepId);
										return node.yard
											? report(await running(step, c))
											: (ordinary?.observe(step, c) ?? unavailable());
									},
								}
							: ordinary;
						const result = hasNative
							? await instance.nativeRelease?.(
									{
										plan,
										policies,
										...(hosted
											? {
													hosted: {
														provider: hosted.provider,
														observe: hosted.observe,
														stepIds: r.nodes
															.filter((n) => n.provider.hosted || n.yard)
															.map((n) => n.step.stepId),
													},
												}
											: undefined),
									},
									ctx,
								)
							: hosted
								? await createReleaseController({
										...ports,
										...hosted,
										tenant,
										store: instance.store,
									}).advance(plan, policies, ctx)
								: undefined;
						if (!result) return deny("UNSUPPORTED");
						if (!result.ok) return result;
						const { steps } = result.value;
						if (steps.some((s) => s.status === "UNKNOWN_OUTCOME"))
							return deny("UNKNOWN_OUTCOME");
						if (steps.some((s) => s.required && s.status === "REVOKED"))
							return deny("REVOKED");
						if (
							steps.some((s) => s.required && s.status === "HEALTH_BREACH") ||
							!steps.some((s) => s.status === "PENDING" || s.status === "READY")
						)
							return deny("INSUFFICIENT_EVIDENCE");
						return {
							ok: true,
							pending: steps.some((step) => step.status === "PENDING"),
							value: [
								plan.planDigest,
								...r.nodes.map((n) => n.operationId),
								decisions.length === 1 && decisions[0]
									? decisions[0]
									: planIdentity(decisions),
							],
						};
					} finally {
						active.delete(ctx);
						try {
							await Promise.allSettled(
								Array.from(leases.values(), (lease) =>
									transport().release(lease),
								),
							);
						} finally {
							advancing = false;
						}
					}
				},
			},
		};
	}
	return {
		app,
		runtime,
		bind,
		credentialRefs: [
			...new Set(
				targets
					.filter((t) => !t.input.cluster)
					.map((t) => t.input.credentialRef),
			),
		],
		...(aws
			? {
					awsCredentialRef: aws.credentialRef,
					awsCredentialScope: `cd-realize:${aws.target.campId}`,
				}
			: undefined),
		get cutover() {
			return gate ?? unavailable();
		},
		async reprice(request, ctx) {
			const r = await current(ctx);
			if (request.subjectId !== r.plan.releaseId || !priced(r, ctx)) return;
			const { planDigest, currency: reviewedCurrency, ceilingMinor } = r.plan;
			const { projectedMinor: costMinor, currency } = r.plan;
			return {
				planDigest,
				reviewedCurrency,
				ceilingMinor,
				costMinor,
				currency,
			};
		},
		async details(subject, ctx) {
			const r = await current(ctx).catch(() => undefined);
			if (
				!r ||
				subject.app !== r.plan.app ||
				subject.releaseId !== r.plan.releaseId ||
				(subject.planId && subject.planId !== r.plan.planDigest) ||
				(subject.operationId &&
					!r.nodes.some((n) => n.operationId === subject.operationId))
			)
				return;
			return {
				assurance: (
					r.nodes.find((n) => n.operationId === subject.operationId) ?? r
				).step.assurance,
				pendingApprovals:
					(await reviewed(backend(), r.plan)).version === 1 ? 1 : 0,
			};
		},
	};
}
