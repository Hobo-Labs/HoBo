import { createHash } from "node:crypto";
import { toJson } from "@bufbuild/protobuf";
import type { EventEnvelope } from "@hobo/core";
import {
	type VerificationResultRecord,
	VerificationSpecRecordSchema,
	VerificationStopCause,
	VerificationVerdict,
} from "../_generated/cd_pb.js";
import {
	checkVerificationRerunRequest,
	checkVerificationStopRequest,
} from "../_generated/cue/verification/parse.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import type {
	CdAction,
	CdAuthorizer,
	CdBase,
	CdContext,
	Outcome,
	Refusal,
	TelemetrySink,
	VerificationCommands,
	VerificationId,
	VerifyPort,
} from "../ports.js";
import { emitMetrics } from "../telemetry/advisory.js";
import {
	foldVerification,
	startedBody,
	stoppedEvents,
	type VerificationState,
} from "./journal.js";
import { refuse } from "./reasons.js";
import { type RevisionReader, revisionStanding } from "./revision.js";
import { READINESS_SUITE } from "./spec.js";

const APPEND_ATTEMPTS = 8;

export type VerificationCommandDeps = CdBase &
	Readonly<{
		desired: RevisionReader;
		suites: VerifyPort;
		authorizer: CdAuthorizer;
		telemetry?: TelemetrySink;
	}>;

function rerunId(
	tenant: string,
	rerunOf: string,
	idempotencyKey: string,
): VerificationId {
	const digest = createHash("sha256")
		.update(JSON.stringify(["rerun", tenant, rerunOf, idempotencyKey]))
		.digest("hex");
	return `ver-${digest.slice(0, 32)}` as VerificationId;
}

export function createVerificationCommands(
	d: VerificationCommandDeps,
): VerificationCommands {
	async function load(
		id: VerificationId,
	): Promise<VerificationState | undefined> {
		const events: EventEnvelope[] = [];
		for await (const event of d.store.read(CD_STREAMS.verification(id)))
			events.push(event);
		return events.every((event) => event.tenant === d.tenant)
			? foldVerification(events)
			: undefined;
	}

	async function find(
		id: VerificationId,
		ctx: CdContext,
	): Promise<Outcome<VerificationState>> {
		const state = ctx.tenant === d.tenant ? await load(id) : undefined;
		return state
			? { ok: true, value: state }
			: refuse("verification-unknown", `no verification ${id}`, id);
	}

	async function authorize(
		action: CdAction,
		state: VerificationState,
		ctx: CdContext,
	): Promise<Outcome<string>> {
		const decision = await d.authorizer.authorize(
			action,
			{
				verificationId: state.id,
				campId: state.campId,
				buildId: state.buildId,
			},
			ctx,
		);
		if (!decision.ok) return decision;
		if (decision.value.proposalOnly)
			return refuse(
				"verification-proposal-only",
				`${action} by ${ctx.principal.kind}:${ctx.principal.id} is proposal-only`,
				state.id,
			);
		return { ok: true, value: decision.value.decisionId };
	}

	async function unsupported(
		state: VerificationState,
	): Promise<Refusal | undefined> {
		for (const { suite } of state.spec?.suites ?? []) {
			if (suite === READINESS_SUITE) continue;
			const supported =
				(await d.suites.supports?.({ suite, campId: state.campId })) ?? true;
			if (!supported)
				return refuse(
					"verification-suite-unsupported",
					`suite ${suite} cannot run on Camp ${state.campId}`,
					suite,
				);
		}
		return undefined;
	}

	function count(
		name: string,
		state: VerificationState,
		result?: VerificationResultRecord,
	): void {
		void emitMetrics(d.telemetry, [
			{
				name,
				kind: "counter",
				value: 1,
				unit: "{verification}",
				atMs: d.now(),
				attributes: {
					"hobo.camp.id": state.campId,
					"hobo.build.id": state.buildId,
					...(result && {
						"hobo.verification.verdict": VerificationVerdict[result.verdict],
					}),
				},
			},
		]);
	}

	return {
		async rerun(input, ctx) {
			const parsed = checkVerificationRerunRequest(input);
			if (!parsed.ok)
				return refuse(
					"verification-request-invalid",
					"the re-run request does not parse",
				);
			const request = parsed.value;
			const found = await find(request.verificationId as VerificationId, ctx);
			if (!found.ok) return found;
			const prior = found.value;
			const decision = await authorize("verification.rerun", prior, ctx);
			if (!decision.ok) return decision;

			const id = rerunId(d.tenant, prior.id, request.idempotencyKey);
			const replay = (existing: VerificationState): Outcome<VerificationId> =>
				existing.rerun?.reason === request.reason
					? { ok: true, value: id }
					: refuse(
							"verification-idempotency-mismatch",
							"the idempotency key was used with a different reason",
							id,
						);
			const existing = await load(id);
			if (existing) return replay(existing);
			if (!prior.result)
				return refuse(
					"verification-still-running",
					`verification ${prior.id} has not finished`,
					prior.id,
				);
			if (!prior.spec)
				return refuse(
					"verification-spec-invalid",
					"the recorded spec does not parse",
					prior.id,
				);
			const setId =
				prior.deployment?.setId ??
				prior.rerun?.setId ??
				(await d.desired.current(prior.campId))?.setId ??
				"";
			const standing = await revisionStanding(d.desired, {
				campId: prior.campId,
				buildId: prior.buildId,
				setId,
			});
			if (standing === "superseded")
				return refuse(
					"verification-revision-superseded",
					`Camp ${prior.campId} no longer runs the revision ${prior.id} verified`,
					prior.campId,
				);
			if (standing === "unobserved")
				return refuse(
					"verification-revision-unobserved",
					`Camp ${prior.campId} has not converged on Set ${setId}`,
					prior.campId,
				);
			const refusal = await unsupported(prior);
			if (refusal) return refusal;

			const startedAtMs = ctx.now();
			try {
				await d.store.append(
					CD_STREAMS.verification(id),
					[
						{
							type: CD_EVENTS.VerificationStarted,
							data: startedBody({
								id,
								buildId: prior.buildId,
								campId: prior.campId,
								cohortAware: prior.cohortAware,
								...(prior.deployment && { deployment: prior.deployment }),
								startedAtMs,
								spec: toJson(VerificationSpecRecordSchema, prior.spec),
								rerun: {
									rerunOf: prior.id,
									setId,
									reason: request.reason,
									requestedBy: `${ctx.principal.kind}:${ctx.principal.id}`,
									decisionId: decision.value,
								},
							}),
						},
					],
					{
						expectedSeq: 0,
						actor: ctx.principal,
						tenant: d.tenant,
						correlationId: id,
					},
				);
			} catch (error) {
				const raced = await load(id);
				if (!raced) throw error;
				return replay(raced);
			}
			count("hobo.cd.verification.started", prior);
			return { ok: true, value: id };
		},

		async stop(input, ctx) {
			const parsed = checkVerificationStopRequest(input);
			if (!parsed.ok)
				return refuse(
					"verification-request-invalid",
					"the stop request does not parse",
				);
			const id = parsed.value.verificationId as VerificationId;
			let found = await find(id, ctx);
			if (!found.ok) return found;
			const decision = await authorize("verification.stop", found.value, ctx);
			if (!decision.ok) return decision;
			for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
				const state = found.value;
				if (state.result)
					return state.stopped?.cause === VerificationStopCause.REQUESTED
						? { ok: true, value: state.result }
						: refuse(
								"verification-already-finished",
								`verification ${id} finished before it was stopped`,
								id,
							);
				const { result, events } = stoppedEvents(state, {
					cause: VerificationStopCause.REQUESTED,
					reason: parsed.value.reason,
					atMs: ctx.now(),
					requestedBy: `${ctx.principal.kind}:${ctx.principal.id}`,
					decisionId: decision.value,
				});
				try {
					await d.store.append(CD_STREAMS.verification(id), events, {
						expectedSeq: state.seq,
						actor: ctx.principal,
						tenant: d.tenant,
						correlationId: id,
					});
					count("hobo.cd.verification.completed", state, result);
					return { ok: true, value: result };
				} catch (error) {
					found = await find(id, ctx);
					if (!found.ok) return found;
					if (found.value.seq === state.seq) throw error;
				}
			}
			return refuse(
				"verification-journal-conflict",
				`verification ${id} kept changing while it was being stopped`,
				id,
			);
		},
	};
}
