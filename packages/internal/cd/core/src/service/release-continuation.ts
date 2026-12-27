import type {
	DurableEventStore,
	EventEnvelope,
	JsonObject,
	JsonValue,
	PrincipalRef,
} from "@hobo/core";
import { compareInstants, instant } from "@hobo/core/order";
import { parseDigest } from "../artifacts/digest.js";
import { uncheckedDecision } from "../authz/release.js";
import {
	AuthorityUnchecked,
	assertActive,
	checked,
	refuseUnchecked,
	uncheckedRefusal,
} from "../authz/unchecked.js";
import { refuse } from "../builds/reasons.js";
import { isConflict, leaseRunner } from "../fanout/journal.js";
import type {
	ReleaseContentGrant,
	ReleaseContentRequest,
} from "../feed/release-content.js";
import type { CdContext, Digest, Outcome } from "../ports.js";
import {
	digestOf,
	isJsonObject,
	isText,
	toJsonValue,
} from "../promotion/journal.js";
import {
	parseReleaseActionRequest,
	parseReleaseActionResponse,
	type ReleaseActionIntent,
	type ReleaseActionPorts,
} from "./release-actions.js";

type Follow = Readonly<{
	app: string;
	tenant: string;
	store: DurableEventStore;
	holderId: string;
	restore(
		authority: Digest,
		signal: AbortSignal,
	): Promise<PrincipalRef | undefined>;
	content?(
		command: ReleaseActionIntent,
		scope: ReleaseContentRequest,
		ctx: CdContext,
	): Promise<ReleaseContentGrant | undefined>;
	ports: Pick<
		ReleaseActionPorts,
		"current" | "authorize" | "controller" | "role"
	>;
}>;

const leaseMs = 120000;
const running = "release.ObservationRunning";
const scheduled = "release.ObservationScheduled";
const stopped = "release.ObservationStopped";
export const NEVER_STARTED = "never-started";

function conflict() {
	return refuse(
		"CONFLICT",
		"A reviewed release already owns this generation",
		"Inspect its operation before reviewing a new generation",
	);
}
export function followStream(tenant: string, app: string) {
	return `cd-release-follow-${digestOf([tenant, app])}`;
}

export function acceptedReceipt(
	event: EventEnvelope,
	d: JsonObject,
	app: string,
) {
	const decision = event.data;
	if (
		event.streamId !== `cd-release-command-${d.requestRef}` ||
		event.type !== "release.CommandDecided" ||
		event.v !== 1 ||
		event.seq !== 2 ||
		!isJsonObject(decision) ||
		decision.requestDigest !== d.requestDigest ||
		decision.operationId !== d.operationId
	)
		return;
	const value = parseReleaseActionResponse(decision.response);
	if (
		value?.decision !== "accepted" ||
		value.operationId !== d.operationId ||
		value.app !== app
	)
		return;
	if (
		d.admission !== undefined &&
		(d.actor !== digestOf(event.actor) ||
			d.admission !== digestOf(value.evidenceRefs) ||
			value.evidenceRefs[0] !== d.planDigest ||
			value.evidenceRefs[1] !== d.operationId ||
			!isJsonObject(d.request) ||
			value.subjectId !== d.request.subjectId)
	)
		return;
	return value;
}

export function createReleaseContinuation({
	tenant,
	app,
	store,
	holderId,
	restore,
	content,
	ports,
}: Follow) {
	const stream = followStream(tenant, app);
	const lease = leaseRunner(store, tenant, holderId, leaseMs);
	async function head() {
		const revision = store.getStreamHead?.(stream)?.revision;
		let last: EventEnvelope | undefined;
		for await (const event of store.read(stream, revision || undefined)) {
			if (
				event.tenant !== tenant ||
				event.streamId !== stream ||
				event.v !== 1 ||
				(event.type !== scheduled &&
					event.type !== stopped &&
					event.type !== running)
			)
				throw new Error("Invalid release observation stream");
			last = event;
		}
		return last;
	}
	async function append(
		seq: number,
		actor: PrincipalRef,
		type: string,
		data: JsonValue,
	) {
		try {
			const result = await store.append(stream, [{ type, data }], {
				tenant,
				actor,
				expectedSeq: seq,
			});
			if (result.appended.length !== 1)
				throw new Error("Missing release observation receipt");
			return true;
		} catch (error) {
			if (isConflict(error)) return false;
			throw error;
		}
	}
	function identity(d: JsonValue) {
		if (!isJsonObject(d)) throw new Error("Invalid release observation");
		return {
			operationId: d.operationId,
			requestDigest: d.requestDigest,
			generation: d.generation,
			...(d.planDigest ? { planDigest: d.planDigest } : undefined),
		};
	}
	async function stop(
		seq: number,
		data: JsonValue,
		actor: PrincipalRef,
		reason: string,
	) {
		await append(
			seq,
			actor,
			stopped,
			toJsonValue({ ...identity(data), reason }),
		);
	}
	function schedule(
		command: ReleaseActionIntent,
		ctx: CdContext,
		authority: Digest,
	) {
		const { request, subject, operationId, requestDigest } = command;
		if (
			(request.verb !== "execute" && request.verb !== "recover") ||
			request.app !== app ||
			request.subjectId !== subject.subjectId ||
			request.params.planDigest !== subject.planDigest ||
			ctx.tenant !== tenant ||
			subject.tenant !== tenant ||
			subject.app !== app ||
			ctx.principal.kind !== "user" ||
			ctx.principal.delegatedBy ||
			!parseDigest(authority)
		)
			return;
		return {
			authority,
			actor: digestOf(ctx.principal),
			generation: subject.generation,
			operationId,
			requestDigest,
			requestRef: digestOf([tenant, request.idempotencyKey]),
			subject: digestOf(subject),
			expiresAt: subject.expiresAt,
			request: {
				...request,
				reason: "Continue reviewed release",
				idempotencyKey: `follow-${operationId.slice(7)}`,
			},
		};
	}
	async function record(
		command: ReleaseActionIntent,
		ctx: CdContext,
		authority: Digest,
		pending: boolean,
	) {
		const data = schedule(command, ctx, authority);
		if (!data) throw new Error("Unscoped release observation");
		const last = await head();
		if (last && isJsonObject(last.data)) {
			if (last.type === running || last.data.admission)
				throw new Error("Active release submission");
			if (
				last.type === scheduled &&
				Number(last.data.generation) > command.subject.generation
			)
				return;
			if (
				!pending &&
				last.type === scheduled &&
				last.data.operationId === command.operationId
			)
				await stop(last.seq, last.data, ctx.principal, "settled");
		}
		if (
			pending &&
			!(await append(
				last?.seq ?? 0,
				ctx.principal,
				scheduled,
				toJsonValue(data),
			))
		)
			throw new Error("Concurrent release observation");
	}
	async function submit(
		command: ReleaseActionIntent,
		ctx: CdContext,
		authority: Digest,
	): Promise<Outcome<readonly Digest[]>> {
		const { subject, operationId } = command;
		const admit = ports.controller.admit;
		if (!admit)
			return refuse(
				"UNAVAILABLE",
				"Missing controller admission",
				"Use a reviewed release controller",
			);
		const submitted = schedule(command, ctx, authority);
		if (ctx.signal?.aborted)
			return refuseUnchecked(new AuthorityUnchecked("CANCELLED"), ctx);
		if (!submitted)
			return refuse(
				"REVOKED",
				"Unscoped release submission",
				"Renew the original grant",
			);
		if (
			subject.state !== "ready" ||
			compareInstants(instant(subject.expiresAt), instant(ctx.now())) <= 0
		)
			return refuse(
				"STALE_PLAN",
				"Release plan unavailable",
				"Review a current plan",
			);
		const last = await head();
		if (last) {
			const d = last.data;
			if (last.type !== stopped || !isJsonObject(d)) return conflict();
			if (d.generation === subject.generation && d.reason === "UNKNOWN_OUTCOME")
				return refuse(
					"UNKNOWN_OUTCOME",
					"Unresolved release operation",
					"Reconcile provider evidence",
				);
			const renewed =
				d.reason === "REVOKED" &&
				d.planDigest === subject.planDigest &&
				d.operationId === operationId;
			if (Number(d.generation) >= subject.generation && !renewed)
				return conflict();
		}
		const result = await admit(command, ctx).catch((error) =>
			refuseUnchecked(error, ctx),
		);
		if (!result.ok) return result;
		const refs = result.value;
		if (
			refs.length < 3 ||
			refs.length > 64 ||
			refs[0] !== subject.planDigest ||
			refs[1] !== operationId ||
			new Set(refs.slice(1, -1)).size !== refs.length - 2 ||
			refs.some((ref) => !parseDigest(ref))
		)
			return refuse(
				"INSUFFICIENT_EVIDENCE",
				"Controller returned an invalid operation receipt",
				"Review the operation bindings",
			);
		if (
			ctx.signal?.aborted ||
			compareInstants(instant(subject.expiresAt), instant(ctx.now())) <= 0
		)
			return conflict();
		const data = toJsonValue({
			...submitted,
			admission: digestOf(refs),
			planDigest: subject.planDigest,
		});
		return (await append(last?.seq ?? 0, ctx.principal, scheduled, data))
			? result
			: conflict();
	}
	async function decided(d: JsonObject) {
		if (!isText(d.requestRef) || !parseDigest(d.requestRef)) return false;
		const key = `cd-release-command-${d.requestRef}`;
		let claimed = false;
		let accepted = false;
		for await (const event of store.read(key)) {
			if (event.tenant !== tenant || event.streamId !== key || event.v !== 1)
				return false;
			if (
				!claimed &&
				event.seq === 1 &&
				event.type === "release.CommandClaimed" &&
				isJsonObject(event.data) &&
				event.data.operationId === d.operationId &&
				event.data.requestDigest === d.requestDigest
			) {
				claimed = true;
				continue;
			}
			if (!claimed || accepted || !acceptedReceipt(event, d, app)) return false;
			accepted = true;
		}
		return accepted;
	}
	async function revalidate(d: JsonObject, service: CdContext) {
		const authority = isText(d.authority) && parseDigest(d.authority);
		const operationId = isText(d.operationId) && parseDigest(d.operationId);
		const requestDigest =
			isText(d.requestDigest) && parseDigest(d.requestDigest);
		const request = parseReleaseActionRequest(d.request ?? null);
		if (
			!authority ||
			!operationId ||
			!requestDigest ||
			!request ||
			request.app !== app ||
			(request.verb !== "execute" && request.verb !== "recover")
		)
			throw new Error("Invalid release observation");
		const signal = AbortSignal.any([
			...(service.signal ? [service.signal] : []),
			AbortSignal.timeout(90000),
		]);
		const principal = await checked({ signal }, () =>
			restore(authority, signal),
		);
		assertActive({ signal });
		if (
			principal?.kind !== "user" ||
			principal.delegatedBy ||
			digestOf(principal) !== d.actor
		)
			return "REVOKED" as const;
		const ctx = { ...service, principal, signal };
		const role = await checked(ctx, () => ports.role(principal, request, ctx));
		assertActive(ctx);
		if (
			role !== (request.verb === "execute" ? "executor" : "incident-operator")
		)
			return "REVOKED" as const;
		const subject = await checked(ctx, () => ports.current(request, ctx));
		assertActive(ctx);
		if (
			subject?.state !== "ready" ||
			subject.tenant !== tenant ||
			subject.app !== app ||
			subject.subjectId !== request.subjectId ||
			subject.planDigest !== request.params.planDigest ||
			compareInstants(instant(subject.expiresAt), instant(ctx.now())) <= 0 ||
			digestOf(subject) !== d.subject
		)
			return "STALE_PLAN" as const;
		const decision = await checked(ctx, () =>
			ports.authorize(request, subject, ctx),
		);
		assertActive(ctx);
		const undecided = uncheckedDecision(decision);
		if (undecided) throw undecided;
		if (decision.reason === "STALE_PLAN") return "STALE_PLAN" as const;
		if (!decision.allowed || decision.reason !== "AUTHORIZED")
			return "REVOKED" as const;
		if (compareInstants(instant(subject.expiresAt), instant(ctx.now())) <= 0)
			return "STALE_PLAN" as const;
		return { command: { request, subject, operationId, requestDigest }, ctx };
	}
	async function authorizeContent(
		scope: ReleaseContentRequest,
		service: CdContext,
	) {
		if (
			!content ||
			service.signal?.aborted ||
			service.tenant !== tenant ||
			scope.tenant !== tenant ||
			service.principal.kind !== "agent" ||
			service.principal.delegatedBy ||
			!scope.reconcilerId ||
			service.principal.id !== scope.reconcilerId ||
			!scope.keyThumbprint
		)
			return;
		try {
			const selection = Object.freeze({ ...scope });
			const last = await head();
			if (last?.type !== scheduled || !isJsonObject(last.data)) return;
			const d = last.data;
			if (
				!d.admission ||
				!isJsonObject(d.request) ||
				d.request.subjectId !== selection.releaseId ||
				!(await decided(d))
			)
				return;
			const live = await revalidate(d, service);
			if (live === "REVOKED" || live === "STALE_PLAN") return;
			const { command, ctx } = live;
			const { subject } = command;
			if (
				subject.planDigest !== d.planDigest ||
				subject.generation !== d.generation ||
				subject.expiresAt !== d.expiresAt ||
				(await head())?.seq !== last.seq ||
				ctx.signal.aborted
			)
				return;
			const grant = await content(command, selection, ctx);
			if (
				grant?.planDigest !== subject.planDigest ||
				!grant.decision.allowed ||
				grant.decision.reason !== "AUTHORIZED" ||
				!Number.isSafeInteger(grant.expiresAt) ||
				compareInstants(instant(grant.expiresAt), instant(subject.expiresAt)) >
					0 ||
				(await head())?.seq !== last.seq ||
				ctx.signal.aborted ||
				compareInstants(instant(grant.expiresAt), instant(ctx.now())) <= 0
			)
				return;
			return grant;
		} catch {
			return;
		}
	}
	async function neverStarted(d: JsonObject, service: CdContext) {
		const planDigest = isText(d.planDigest) && parseDigest(d.planDigest);
		if (!planDigest || !ports.controller.unsent) return false;
		return ports.controller.unsent(planDigest, service).catch(() => false);
	}
	function recheckable<T>(error: T): AuthorityUnchecked {
		if (error instanceof AuthorityUnchecked) return error;
		throw error;
	}
	function postponed(undecided: AuthorityUnchecked) {
		if (undecided.reason !== "CANCELLED") throw undecided;
	}
	async function tick(service: CdContext) {
		if (service.tenant !== tenant || service.signal?.aborted) return;
		const last = await head();
		if (!last || last.type === stopped) return;
		const d = last.data;
		if (!isJsonObject(d)) throw new Error("Invalid release observation");
		if (last.type === running) {
			if (Number(d.until) <= service.now())
				await stop(
					last.seq,
					d,
					service.principal,
					(await neverStarted(d, service)) ? NEVER_STARTED : "UNKNOWN_OUTCOME",
				);
			return;
		}
		if (!(await decided(d))) {
			if (d.admission && Number(d.expiresAt) <= service.now())
				await stop(last.seq, d, service.principal, "STALE_PLAN");
			return;
		}
		await lease(stream, async () => {
			if ((await head())?.seq !== last.seq) return;

			const live = await revalidate(d, service).catch(recheckable);
			if (live instanceof AuthorityUnchecked) {
				if (Number(d.expiresAt) <= service.now())
					return stop(last.seq, d, service.principal, "STALE_PLAN");
				return postponed(live);
			}
			if (live === "REVOKED" || live === "STALE_PLAN")
				return stop(last.seq, d, service.principal, live);
			const { command, ctx } = live;
			const { signal } = ctx;
			const { subject } = command;
			const claimed = last.seq + 1;
			if (
				!(await append(
					last.seq,
					service.principal,
					running,
					toJsonValue({ ...identity(d), until: ctx.now() + leaseMs }),
				))
			)
				return;
			const reschedule = async (undecided: AuthorityUnchecked) => {
				await append(claimed, service.principal, scheduled, d);
				return postponed(undecided);
			};
			if (signal.aborted)
				return reschedule(new AuthorityUnchecked("CANCELLED"));
			if (compareInstants(instant(subject.expiresAt), instant(ctx.now())) <= 0)
				return stop(claimed, d, service.principal, "STALE_PLAN");
			const result = await ports.controller
				.dispatch(command, ctx)
				.catch(() => undefined);
			if (result?.ok && result.pending) {
				await append(claimed, service.principal, scheduled, d);
				return;
			}
			const undecided = result?.ok === false && uncheckedRefusal(result);
			if (undecided) return reschedule(undecided);
			const code = result?.ok ? "settled" : result?.reasons[0]?.code;
			const reason =
				code === "settled" ||
				code === "REVOKED" ||
				code === "STALE_PLAN" ||
				code === "APPROVAL_REQUIRED" ||
				code === "INSUFFICIENT_EVIDENCE"
					? code
					: "UNKNOWN_OUTCOME";
			await stop(claimed, d, service.principal, reason);
		});
	}
	return { record, submit, tick, authorizeContent };
}
