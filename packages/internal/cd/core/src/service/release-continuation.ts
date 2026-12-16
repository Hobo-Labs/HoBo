import type {
	DurableEventStore,
	EventEnvelope,
	PrincipalRef,
} from "@hobo/core";
import { parseDigest } from "../artifacts/digest.js";
import { leaseRunner } from "../fanout/journal.js";
import type { CdContext, Digest } from "../ports.js";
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
	ports: Pick<
		ReleaseActionPorts,
		"current" | "authorize" | "controller" | "role"
	>;
}>;

const scheduled = "release.ObservationScheduled";
const stopped = "release.ObservationStopped";

export function createReleaseContinuation({
	tenant,
	app,
	store,
	holderId,
	restore,
	ports,
}: Follow) {
	const stream = `cd-release-follow-${digestOf([tenant, app])}`;
	const lease = leaseRunner(store, tenant, holderId, 120000);
	async function head() {
		const revision = store.getStreamHead?.(stream)?.revision;
		let last: EventEnvelope | undefined;
		for await (const event of store.read(stream, revision || undefined)) {
			if (
				event.tenant !== tenant ||
				event.streamId !== stream ||
				event.v !== 1 ||
				(event.type !== scheduled && event.type !== stopped)
			)
				throw new Error("Invalid release observation stream");
			last = event;
		}
		return last;
	}
	async function stop(
		last: EventEnvelope,
		actor: PrincipalRef,
		reason: string,
	) {
		await store.append(stream, [{ type: stopped, data: { reason } }], {
			tenant,
			actor,
			expectedSeq: last.seq,
		});
	}
	async function record(
		command: ReleaseActionIntent,
		ctx: CdContext,
		authority: Digest,
		pending: boolean,
	) {
		const { request, subject, operationId, requestDigest } = command;
		if (
			(request.verb !== "execute" && request.verb !== "recover") ||
			ctx.tenant !== tenant ||
			subject.tenant !== tenant ||
			subject.app !== app ||
			ctx.principal.kind !== "user" ||
			ctx.principal.delegatedBy
		)
			throw new Error("Unscoped release observation");
		const last = await head();
		if (
			last?.type === scheduled &&
			isJsonObject(last.data) &&
			Number(last.data.generation) > subject.generation
		)
			return;
		if (!pending) {
			if (
				last?.type === scheduled &&
				isJsonObject(last.data) &&
				last.data.operationId === operationId
			)
				await stop(last, ctx.principal, "settled");
			return;
		}
		const requestRef = digestOf([tenant, request.idempotencyKey]);
		const data = toJsonValue({
			authority,
			actor: digestOf(ctx.principal),
			generation: subject.generation,
			operationId,
			requestDigest,
			requestRef,
			subject: digestOf(subject),
			request: {
				...request,
				reason: "Continue reviewed release",
				idempotencyKey: `follow-${operationId.slice(7)}`,
			},
		});
		await store.append(stream, [{ type: scheduled, data }], {
			tenant,
			actor: ctx.principal,
			expectedSeq: last?.seq ?? 0,
		});
	}
	async function decided(last: EventEnvelope) {
		const d = last.data;
		if (!isJsonObject(d) || !isText(d.requestRef) || !parseDigest(d.requestRef))
			return false;
		const key = `cd-release-command-${d.requestRef}`;
		for await (const event of store.read(key)) {
			if (event.seq === 1 && event.type === "release.CommandClaimed") continue;
			const decision = event.data;
			if (
				event.tenant !== tenant ||
				event.streamId !== key ||
				event.type !== "release.CommandDecided" ||
				event.v !== 1 ||
				event.seq !== 2 ||
				!isJsonObject(decision) ||
				decision.requestDigest !== d.requestDigest ||
				decision.operationId !== d.operationId
			)
				return false;
			const value = parseReleaseActionResponse(decision.response);
			return (
				value?.decision === "accepted" &&
				value.operationId === d.operationId &&
				value.app === app
			);
		}
		return false;
	}
	async function tick(service: CdContext) {
		if (service.tenant !== tenant || service.signal?.aborted) return;
		const last = await head();
		if (last?.type !== scheduled || !(await decided(last))) return;
		await lease(stream, async () => {
			if ((await head())?.seq !== last.seq) return;
			const d = last.data;
			if (!isJsonObject(d)) throw new Error("Invalid release observation");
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
			const principal = await restore(authority, signal);
			if (
				principal?.kind !== "user" ||
				principal.delegatedBy ||
				digestOf(principal) !== d.actor
			)
				return stop(last, service.principal, "revoked");
			const ctx = { ...service, principal, signal };
			const role = await ports.role(principal, request, ctx);
			const subject = await ports.current(request, ctx);
			if (
				role !==
					(request.verb === "execute" ? "executor" : "incident-operator") ||
				!subject ||
				subject.state !== "ready" ||
				subject.tenant !== tenant ||
				subject.app !== app ||
				subject.subjectId !== request.subjectId ||
				subject.planDigest !== request.params.planDigest ||
				subject.expiresAt <= ctx.now() ||
				digestOf(subject) !== d.subject
			)
				return stop(last, service.principal, "stale");
			const decision = await ports.authorize(request, subject, ctx);
			if (!decision.allowed || decision.reason !== "AUTHORIZED")
				return stop(last, service.principal, "held");
			if (signal.aborted || (await head())?.seq !== last.seq) return;
			const result = await ports.controller
				.dispatch({ request, subject, operationId, requestDigest }, ctx)
				.catch(() => undefined);
			if (!result?.ok || !result.pending)
				await stop(last, service.principal, result?.ok ? "settled" : "held");
		});
	}
	return { record, tick };
}
