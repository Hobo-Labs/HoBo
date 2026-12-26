import { isDeepStrictEqual } from "node:util";
import {
	type DeliveryAction,
	type DeliveryActions,
	parseReleaseActionRequest,
	parseReleaseActionResponse,
} from "@hobo/cd-core/service";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { compareInstants, instant } from "@hobo/core/order";
import type {
	CdAgentContext,
	CdAgentHost,
	CdDeliveryActor,
	CdDeliveryContext,
	CdPipelineGraphContext,
	CdPipelineGraphReader,
	CdReviewEvidence,
} from "@hobo/mcp";
import type { CdActionMount } from "@hobo/ui-control-api";
import { deliveryKey } from "./cd-delivery-key.js";
import type { PipelineGraphSource } from "./cd-pipeline-graph.js";
import { parseCdReleaseArguments } from "./cd-release-command.js";

export type CdDelegation = Pick<
	CdAgentContext,
	"tenant" | "principal" | "subject" | "app" | "camp" | "action" | "subjectId"
> &
	Readonly<{ sessionId: string; expiresAt: number }>;

export type CdPipelineGraphGrant = Pick<
	CdPipelineGraphContext,
	"tenant" | "principal" | "subject" | "pipeline"
> &
	Readonly<{ sessionId: string; expiresAt: number }>;

export type CdDeliveryGrant = Pick<
	CdDeliveryContext,
	"tenant" | "principal" | "subject"
> &
	Readonly<{
		app: string;
		verb: CdDeliveryContext["request"]["verb"];
		sessionId: string;
		expiresAt: number;
	}>;

export type CdMcpDelegation = Readonly<{
	delivery?: Readonly<{
		actions: Pick<DeliveryActions, "dispatch">;
		resolve(
			context: CdDeliveryContext,
			app: string,
		): Promise<CdDeliveryGrant | undefined>;
		audit(
			event: Omit<CdDeliveryGrant, "expiresAt"> & Readonly<{ reason: string }>,
		): void;
	}>;
	actions: CdActionMount;
	resolve(context: CdAgentContext): Promise<CdDelegation | undefined>;
	review(
		grant: CdDelegation,
		signal: AbortSignal,
	): Promise<CdReviewEvidence | undefined>;
	authenticate(
		grant: CdDelegation,
		signal: AbortSignal,
	): Promise<string | undefined>;
	audit(
		event: Omit<CdDelegation, "expiresAt" | "subjectId"> &
			Readonly<{ reason: string }>,
	): void;
	pipelineGraph?: Readonly<{
		cd: PipelineGraphSource;
		resolve(
			context: CdPipelineGraphContext,
		): Promise<CdPipelineGraphGrant | undefined>;
		audit(
			event: Omit<CdPipelineGraphGrant, "expiresAt"> &
				Readonly<{
					reason: "INSPECTED" | "NOT_FOUND" | "DENIED" | "UNAVAILABLE";
				}>,
		): void;
	}>;
}>;

function delegated(context: Pick<CdAgentContext, "principal">) {
	if (context.principal.kind !== "agent" || !context.principal.delegatedBy)
		return false;
	const seen = new Set<string>();
	for (
		let actor: typeof context.principal | undefined = context.principal;
		actor;
		actor = actor.delegatedBy
	) {
		const key = JSON.stringify([actor.kind, actor.id]);
		if (
			seen.size >= 16 ||
			seen.has(key) ||
			!actor.id.trim() ||
			actor.kind === "system"
		)
			return false;
		seen.add(key);
	}
	return true;
}

function live(
	grant: Pick<CdDelegation, "sessionId" | "expiresAt">,
	now: () => number,
) {
	return (
		Number.isSafeInteger(grant.expiresAt) &&
		compareInstants(instant(grant.expiresAt), instant(now())) > 0 &&
		/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(grant.sessionId)
	);
}

export function createDelegatedPipelineGraphReader(
	d: Pick<CdMcpDelegation, "actions" | "pipelineGraph">,
): CdPipelineGraphReader | undefined {
	const source = d.pipelineGraph;
	if (!source) return;
	async function authorized(context: CdPipelineGraphContext) {
		const { tenant, subject, principal, pipeline, now, signal } = context;
		if (signal.aborted || tenant !== d.actions.tenant || !delegated(context))
			return;
		const grant = await source?.resolve(context);
		if (
			!grant ||
			grant.tenant !== tenant ||
			grant.subject !== subject ||
			grant.pipeline !== pipeline ||
			!isDeepStrictEqual(grant.principal, principal) ||
			!live(grant, now) ||
			signal.aborted
		)
			return;
		return structuredClone({
			tenant,
			subject,
			principal,
			pipeline,
			sessionId: grant.sessionId,
			expiresAt: grant.expiresAt,
		});
	}
	return async (context) => {
		const grant = await authorized(context);
		if (!grant) return;
		const { expiresAt: _, ...reader } = grant;
		let reason: Parameters<typeof source.audit>[0]["reason"] = "UNAVAILABLE";
		try {
			const { readPipelineGraph } = await import("./cd-pipeline-graph.js");
			const graph = await readPipelineGraph(source.cd, context.pipeline);
			const current = await authorized(context);
			if (current?.sessionId !== grant.sessionId) {
				reason = "DENIED";
				return;
			}
			reason = graph ? "INSPECTED" : "NOT_FOUND";
			return graph;
		} finally {
			source.audit({ ...reader, reason });
		}
	};
}

function actionOf(request: CdDeliveryContext["request"]): DeliveryAction {
	switch (request.verb) {
		case "retry-verification":
		case "rollback":
			return {
				...request,
				idempotencyKey: request.idempotencyKey ?? deliveryKey(request),
			};
		default:
			return request;
	}
}

export function createDelegatedDeliveryActor(
	d: Pick<CdMcpDelegation, "actions" | "delivery">,
): CdDeliveryActor | undefined {
	const source = d.delivery;
	if (!source) return;
	return async (context) => {
		const { request, tenant, subject, principal, now, signal } = context;
		if (signal.aborted || tenant !== d.actions.tenant || !delegated(context))
			return;
		const action = actionOf(request);
		let admitted: Omit<CdDeliveryGrant, "expiresAt"> | undefined;
		let reason = "UNAVAILABLE";
		try {
			const result = await source.actions.dispatch(
				action,
				{ tenant, principal, now },
				{
					async admits(app, verb) {
						if (verb !== request.verb || !context.admitsApp(app)) return false;
						const grant = await source.resolve(context, app);
						if (
							!grant ||
							grant.tenant !== tenant ||
							grant.subject !== subject ||
							grant.app !== app ||
							grant.verb !== verb ||
							!isDeepStrictEqual(grant.principal, principal) ||
							!live(grant, now) ||
							signal.aborted
						)
							return false;
						admitted = structuredClone({
							tenant,
							subject,
							principal,
							app,
							verb,
							sessionId: grant.sessionId,
						});
						return true;
					},
				},
			);
			if (!admitted) return;
			if (result.ok === false) {
				const [failure] = result.reasons;
				reason = failure?.code ?? "DENIED";
				return { ok: false, code: reason, message: failure?.message ?? reason };
			}
			const { status, id } = result.value;
			reason = status === "proposed" ? "PROPOSED" : "APPLIED";
			return {
				ok: true,
				receipt: {
					status: status === "proposed" ? "proposed" : "applied",
					verb: request.verb,
					id,
				},
			};
		} finally {
			if (admitted) source.audit({ ...admitted, reason });
		}
	};
}

export function createCdAgentHost(d: CdMcpDelegation): CdAgentHost {
	const reviews = new WeakMap<CdAgentContext, CdReviewEvidence>();
	const grants = new WeakMap<CdAgentContext, CdDelegation>();
	async function authorized(context: CdAgentContext) {
		const {
			signal,
			tenant,
			subject,
			principal,
			app,
			camp,
			action,
			subjectId,
			now,
		} = context;
		if (signal.aborted || tenant !== d.actions.tenant || !delegated(context))
			return;
		const grant = await d.resolve(context);
		if (
			!grant ||
			grant.tenant !== tenant ||
			grant.subject !== subject ||
			grant.app !== app ||
			grant.camp !== camp ||
			grant.action !== action ||
			grant.subjectId !== subjectId ||
			!isDeepStrictEqual(grant.principal, principal) ||
			!live(grant, now) ||
			signal.aborted
		)
			return;
		const prior = grants.get(context);
		if (prior && !isDeepStrictEqual(prior, grant)) return;
		const snapshot = structuredClone({
			tenant,
			subject,
			principal,
			app,
			camp,
			action,
			subjectId,
			sessionId: grant.sessionId,
			expiresAt: grant.expiresAt,
		});
		grants.set(context, snapshot);
		return structuredClone(snapshot);
	}
	async function invoke(
		verb: CdAgentContext["action"],
		body: Uint8Array,
		context: CdAgentContext,
		previewOnly: boolean,
	) {
		const { actions } = d;
		const refused = () => actions.endpoint.error("DENIED");
		if (
			body.byteLength > 65536 ||
			verb !== context.action ||
			!grants.has(context)
		)
			return refused();
		const grant = await authorized(context);
		if (!grant) return refused();
		const { tenant, subject, principal, app, camp, action, sessionId } = grant;
		const audit = (reason: string) =>
			d.audit({
				tenant,
				subject,
				principal: structuredClone(principal),
				app,
				camp,
				action,
				sessionId,
				reason,
			});
		const lifetime = new AbortController();
		const signal = AbortSignal.any([context.signal, lifetime.signal]);
		try {
			const credential = await d.authenticate(structuredClone(grant), signal);
			if (
				!credential ||
				!/^Bearer [!-~]{1,8192}$/u.test(credential) ||
				!(await authorized(context))
			) {
				audit("DENIED");
				return refused();
			}
			const session = await actions.authenticate(
				{ kind: "bearer", value: credential },
				signal,
			);
			if (
				session?.kind !== "bearer" ||
				session.audience !== "cd-operator" ||
				session.tenant !== tenant ||
				!isDeepStrictEqual(session.principal, principal) ||
				!(await authorized(context))
			) {
				audit("DENIED");
				return refused();
			}
			if (verb === "propose") {
				const review = reviews.get(context);
				const request = parseReleaseActionRequest(
					parseBudgetPolicyDocumentJson(
						new TextDecoder("utf-8", { fatal: true }).decode(body),
					),
				);
				if (
					!review ||
					request?.verb !== "propose" ||
					request.app !== app ||
					request.subjectId !== grant.subjectId ||
					request.subjectId !== review.predecessor ||
					request.params.targetId !== review.targetId ||
					request.expectedVersion !== review.expectedVersion ||
					compareInstants(instant(context.now()), instant(review.expiresAt)) >=
						0
				)
					return refused();
				const previewScope = previewOnly
					? signal
					: AbortSignal.any([signal, AbortSignal.timeout(15000)]);
				const reader = previewOnly
					? session
					: await actions.authenticate(
							{ kind: "bearer", value: credential },
							previewScope,
						);
				if (
					reader?.kind !== "bearer" ||
					reader.tenant !== tenant ||
					reader.audience !== "cd-operator" ||
					!isDeepStrictEqual(reader.principal, principal)
				)
					return refused();
				const preview = await actions.endpoint.invoke(
					"preview-proposal",
					body,
					{ tenant, principal, now: context.now, signal: previewScope },
				);
				const receipt =
					preview.body instanceof Uint8Array && preview.body.length <= 65536
						? parseReleaseActionResponse(
								parseBudgetPolicyDocumentJson(
									new TextDecoder("utf-8", { fatal: true }).decode(
										preview.body,
									),
								),
							)
						: undefined;
				if (receipt?.decision === "denied") {
					audit(receipt.reason);
					return preview;
				}
				if (
					preview.status !== 200 ||
					receipt?.decision !== "inspected" ||
					receipt.app !== app ||
					receipt.subjectId !== request.subjectId ||
					receipt.evidenceRefs.length !== 6 ||
					(!previewOnly &&
						receipt.evidenceRefs[0] !== request.idempotencyKey) ||
					receipt.evidenceRefs[1] !== review.planDigest ||
					receipt.evidenceRefs[2] !== review.targetId ||
					!isDeepStrictEqual(
						await d.review(structuredClone(grant), signal),
						review,
					) ||
					compareInstants(instant(context.now()), instant(review.expiresAt)) >=
						0 ||
					!(await authorized(context))
				) {
					audit("DENIED");
					return refused();
				}
				if (previewOnly) {
					audit(receipt.reason);
					return preview;
				}
			}
			if (previewOnly) return refused();
			const result = await actions.endpoint.invoke(verb, body, {
				tenant,
				principal,
				now: context.now,
				signal,
			});
			const decision =
				result.body instanceof Uint8Array && result.body.byteLength <= 65536
					? parseReleaseActionResponse(
							JSON.parse(
								new TextDecoder("utf-8", { fatal: true }).decode(result.body),
							),
						)
					: undefined;
			audit(decision?.reason ?? "UNAVAILABLE");
			return result;
		} finally {
			lifetime.abort();
		}
	}
	return {
		parse: (argv) => parseCdReleaseArguments(argv, true),
		async current(context) {
			const grant = await authorized(context);
			if (!grant) return;
			const review = await d.review(grant, context.signal);
			if (!review || !(await authorized(context))) return;
			reviews.set(context, structuredClone(review));
			return review;
		},
		invoke: (verb, body, context) => invoke(verb, body, context, false),
		preview: (body, context) => invoke("propose", body, context, true),
	};
}
