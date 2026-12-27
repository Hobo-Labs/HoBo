import { create } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import { SetOrigin, SetRecordSchema } from "../../src/_generated/cd_pb.js";
import { parseDigest, sha256Digest } from "../../src/artifacts/digest.js";
import { refuse } from "../../src/builds/reasons.js";
import { CD_EVENTS, CD_STREAMS, SET_SCHEMA } from "../../src/events.js";
import type { ReleaseContentRequest } from "../../src/feed/release-content.js";
import { promotionIdFor } from "../../src/promotion/ids.js";
import { createPlanGeneration } from "../../src/promotion/release-plan.js";
import { releaseOperationId } from "../../src/reconcile/release-operations.js";
import {
	createReleaseActionEndpoint,
	createReleaseActionHandler,
	createReleaseActionService,
	createReleaseContinuation,
	keepSetCommand,
	parseReleaseActionResponse,
	RELEASE_ACTION_REASONS,
	RecoveryRefused,
	type ReleaseActionIntent,
	type ReleaseActionPorts,
	type ReleaseActionRequest,
	type ReleaseActionRole,
	type ReleaseActionSubject,
	type ReleaseActionVerb,
} from "../../src/service/index.js";
import { encodeSet } from "../../src/sets/codec.js";
import {
	clock,
	context,
	digestOf,
	MemoryEventStore,
	signal,
	T0,
	TENANT,
} from "../../src/testing/sources/support.js";
import { get, json } from "./harness.js";
import { proof, releaseWorld } from "./release-world.js";

const app = "checkout";
const subjectId = digestOf("release");
const targetId = digestOf("target");
const planDigest = digestOf("plan");
const evidenceDigest = digestOf("provider");
const write = {
	v: 1 as const,
	app,
	subjectId,
	reason: "Review release 2.3",
	idempotencyKey: "key-1",
	expectedVersion: 3,
};
function request(verb: ReleaseActionVerb): ReleaseActionRequest {
	switch (verb) {
		case "inspect-source":
			return {
				v: 1,
				app,
				verb,
				subjectId: "registry",
				params: { subscription: "stable" },
			};
		case "adopt":
			return {
				...write,
				verb,
				subjectId: "registry",
				params: { candidateId: digestOf("candidate") },
			};
		case "propose":
			return { ...write, verb, params: { targetId } };
		case "resolve-uncertain":
			return {
				...write,
				verb,
				params: { planDigest, evidenceDigest, outcome: "accepted" },
			};
		default:
			return { ...write, verb, params: { planDigest } };
	}
}

const routes = {
	"inspect-source": "inspect",
	adopt: "adopt",
	propose: "review",
	approve: "review",
	reject: "review",
	execute: "dispatch",
	pause: "dispatch",
	resume: "dispatch",
	retry: "dispatch",
	recover: "dispatch",
	"resolve-uncertain": "dispatch",
} satisfies Record<ReleaseActionVerb, string>;
const verbs = [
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
] as const;
type Role = ReleaseActionRole | "unscoped";
const allowed = {
	reader: ["inspect-source"],
	"proposal-agent": ["inspect-source", "adopt", "propose"],
	approver: ["inspect-source", "approve", "reject"],
	executor: ["inspect-source", "execute", "pause", "resume", "retry"],
	"incident-operator": [
		"inspect-source",
		"pause",
		"recover",
		"resolve-uncertain",
	],
	unscoped: [],
} satisfies Record<Role, readonly ReleaseActionVerb[]>;
const roles = [
	"reader",
	"proposal-agent",
	"approver",
	"executor",
	"incident-operator",
	"unscoped",
] as const;

function host(role: Role) {
	const time = clock();
	const ctx = context(time.now, {
		kind: role === "proposal-agent" ? "agent" : "user",
		id: "operator",
	});
	const journal = new MemoryEventStore();
	const append = vi.spyOn(journal, "append");
	const calls: string[] = [];
	const commands: ReleaseActionIntent[] = [];
	const invoke = async (port: string, command?: ReleaseActionIntent) => {
		calls.push(port);
		if (command) commands.push(command);
		return { ok: true as const, value: [evidenceDigest] };
	};
	const subject: ReleaseActionSubject = {
		tenant: TENANT,
		app,
		subjectId,
		generation: 6,
		version: 3,
		state: "ready",
		targetId,
		planDigest,
		stepId: "publish",
		expiresAt: T0 + 60000,
		proposer: { kind: "user", id: "maker" },
	};
	const ports: ReleaseActionPorts = {
		tenant: TENANT,
		journal,
		role: async () => (role === "unscoped" ? undefined : role),
		current: async (action) => ({
			...subject,
			subjectId: action.subjectId,
			state:
				action.verb === "retry"
					? "retryable"
					: action.verb === "resume"
						? "paused"
						: action.verb === "resolve-uncertain"
							? "uncertain"
							: "ready",
			retrySafe: true,
		}),
		authorize: async () => ({ allowed: true, reason: "AUTHORIZED" }),
		providerEvidence: async () => ({ status: "accepted", evidenceDigest }),
		sources: { inspect: () => invoke("inspect") },
		releases: { adopt: (command) => invoke("adopt", command) },
		decisions: { review: (command) => invoke("review", command) },
		controller: { dispatch: (command) => invoke("dispatch", command) },
	};
	const service = createReleaseActionService(ports);
	const handle = createReleaseActionHandler(service, async () => ctx, time.now);
	return {
		ctx,
		journal,
		append,
		calls,
		commands,
		subject,
		ports,
		time,
		service,
		handle,
	};
}
async function proposalHost(recovery: "restore" | "unavailable" = "restore") {
	const h = host("proposal-agent");
	const world = releaseWorld();
	const { input, plan, id, targetId } = await world.prepare("host", recovery);
	const ctx = { ...world.ctx, principal: h.ctx.principal };
	const current = {
		...h.subject,
		tenant: ctx.tenant,
		app: plan.app,
		subjectId: id,
		planDigest: plan.planDigest,
		targetId,
		generation: plan.generation,
		expiresAt: plan.expiresAt,
	};
	const snapshot = {
		current: input,
		observed: {
			targetId,
			revision: "3.0.0",
			currentVersion: "3.0.0",
			previousVersion: "2.9.0",
			observedAt: ctx.now(),
			exposure: { unit: "assignments" as const, numerator: 1, denominator: 1 },
		},
		pendingApprovals: 1,
		promotions: [digestOf("promotion")],
	};
	const evidence = {
		trusted: true,
		buildRequired: false,
		compatible: true,
		expiresAt: plan.expiresAt,
	};
	const ports: ReleaseActionPorts = {
		...h.ports,
		tenant: ctx.tenant,
		current: async () => current,
		proposals: {
			mayRead: async () => true,
			snapshot: async () => snapshot,
			evidence: async () => evidence,
		},
	};
	const service = createReleaseActionService(ports);
	const draft = {
		...write,
		app: plan.app,
		subjectId: id,
		verb: "propose" as const,
		params: { targetId },
	};
	return { ...h, ctx, ports, service, draft, snapshot, evidence, current };
}
function rawPost(body: string, verb = "execute") {
	return {
		method: "POST",
		path: `/v1/cd/actions/${verb}`,
		headers: { "content-type": "application/json" },
		body: new TextEncoder().encode(body),
	};
}

function post<T>(body: T, verb = "execute") {
	return rawPost(JSON.stringify(body), verb);
}
describe("release actions", () => {
	it.each(
		roles.flatMap((role) =>
			verbs.map((verb) => ({
				role,
				verb,
				allow: allowed[role].some((item) => item === verb),
			})),
		),
	)("$role $verb permitted = $allow", async ({ role, verb, allow }) => {
		const h = host(role);
		const result = await h.service.dispatch(request(verb), h.ctx);
		if (verb === "propose" && allow) {
			expect(result.reason).toBe("INSUFFICIENT_EVIDENCE");
			expect(h.append).not.toHaveBeenCalled();
			expect(h.calls).toEqual([]);
			return;
		}
		expect(h.calls).toEqual(allow ? [routes[verb]] : []);
		expect(result.reason).toBe(
			!allow ? "DENIED" : verb === "inspect-source" ? "INSPECTED" : "ACCEPTED",
		);
		expect(result.evidenceRefs).toEqual(allow ? [evidenceDigest] : []);
		if (allow && verb !== "inspect-source") {
			expect(result.operationId).toMatch(/^sha256:[a-f0-9]{64}$/);
			expect(h.commands[0]).toMatchObject({
				operationId: result.operationId,
				subject: { generation: 6, targetId },
				request: request(verb),
			});
			expect(h.append).toHaveBeenCalledTimes(2);
		} else {
			expect(result.operationId).toBeUndefined();
			expect(h.append).not.toHaveBeenCalled();
		}
	});
	it("links execute and its approved retry to the same reviewed provider operation", async () => {
		const h = host("executor");
		const op = "deploy";
		const expected = releaseOperationId({
			plan: h.subject,
			targetId,
			stepId: h.subject.stepId,
			action: op,
		});
		const service = createReleaseActionService({
			...h.ports,
			current: async (action, ctx) => {
				const subject = await h.ports.current(action, ctx);
				return subject && { ...subject, operation: op };
			},
		});
		for (const verb of ["execute", "retry"] as const) {
			const value = await service.dispatch(
				{ ...write, verb, params: { planDigest }, idempotencyKey: verb },
				h.ctx,
			);
			expect(value).toMatchObject({
				reason: "ACCEPTED",
				operationId: expected,
			});
		}
	});
	it("claims once before work, returns the same receipt after restart and rejects a changed body", async () => {
		const h = host("executor");
		const req = request("execute");
		const results = await Promise.all(
			Array.from({ length: 50 }, () => h.service.dispatch(req, h.ctx)),
		);
		expect(results).toEqual(Array(50).fill(results[0]));
		expect(results[0]?.reason).toBe("ACCEPTED");
		expect(h.append.mock.calls[0]?.[1][0]).toMatchObject({
			type: "release.CommandClaimed",
			data: { operationId: results[0]?.operationId },
		});
		h.time.advance(5000);
		const restarted = createReleaseActionService(h.ports);
		expect(await restarted.dispatch(req, h.ctx)).toEqual(results[0]);
		const changed = {
			...write,
			verb: "execute" as const,
			params: { planDigest },
			reason: "changed",
		};
		expect((await restarted.dispatch(changed, h.ctx)).reason).toBe("CONFLICT");
		expect(h.calls).toEqual(["dispatch"]);
		expect(h.append).toHaveBeenCalledTimes(2);
	});
	it("never dispatches without durable ownership or retries unknown effects", async () => {
		const h = host("executor");
		h.append.mockRejectedValueOnce(new Error("secret provider failure"));
		expect((await h.service.dispatch(request("execute"), h.ctx)).reason).toBe(
			"UNAVAILABLE",
		);
		expect(h.calls).toEqual([]);
		const dispatch = vi
			.spyOn(h.ports.controller, "dispatch")
			.mockRejectedValue(new Error("secret provider failure"));
		const result = await h.service.dispatch(request("execute"), h.ctx);
		expect(result.reason).toBe("UNKNOWN_OUTCOME");
		expect(result.operationId).toBeTruthy();
		expect(JSON.stringify(result)).not.toContain("secret");
		expect(
			await createReleaseActionService(h.ports).dispatch(
				request("execute"),
				h.ctx,
			),
		).toEqual(result);
		expect(dispatch).toHaveBeenCalledTimes(1);
	});
	it("reconciles interrupted decisions after restart without duplicating the effect", async () => {
		const h = host("executor");
		h.ports.controller.dispatch = async () => {
			h.append.mockRejectedValueOnce(new Error("unavailable"));
			return { ok: true, value: [] };
		};
		const result = await h.service.dispatch(request("execute"), h.ctx);
		expect(result.reason).toBe("UNKNOWN_OUTCOME");
		expect(result.operationId).toBeTruthy();
		expect(
			await createReleaseActionService(h.ports).dispatch(
				request("execute"),
				h.ctx,
			),
		).toEqual(result);
		expect(h.append).toHaveBeenCalledTimes(2);
	});
	it("requires evidence when an agent delegates to a user", async () => {
		const h = host("proposal-agent");
		const ctx = context(h.time.now, {
			kind: "user",
			id: "author",
			delegatedBy: h.ctx.principal,
		});
		const result = await h.service.dispatch(request("propose"), ctx);
		expect(result.reason).toBe("INSUFFICIENT_EVIDENCE");
		expect(h.append).not.toHaveBeenCalled();
		expect(h.calls).toEqual([]);
	});
	it("rejects delegated self approval, an agent override and a foreign tenant", async () => {
		const h = host("approver");
		const delegated = context(h.time.now, {
			kind: "user",
			id: "approver",
			delegatedBy: { kind: "user", id: "maker" },
		});
		expect(
			(await h.service.dispatch(request("approve"), delegated)).reason,
		).toBe("SELF_APPROVAL");
		expect(
			(
				await h.service.dispatch(
					request("approve"),
					context(h.time.now, { kind: "agent", id: "agent" }),
				)
			).reason,
		).toBe("DENIED");
		expect(
			(
				await h.service.dispatch(request("approve"), {
					...h.ctx,
					tenant: "other",
				})
			).reason,
		).toBe("DENIED");
		expect(h.calls).toEqual([]);
	});
	it("refuses a proposal whose observation is a full minute old and accepts one a millisecond younger", async () => {
		const h = await proposalHost();
		h.snapshot.observed.observedAt = h.ctx.now() - 60000;
		expect(await h.service.preview(h.draft, h.ctx)).toMatchObject({
			ok: false,
			reason: "INSUFFICIENT_EVIDENCE",
		});
		h.snapshot.observed.observedAt = h.ctx.now() - 59999;
		expect((await h.service.preview(h.draft, h.ctx)).ok).toBe(true);
	});
	it("checks authority again between proposal and execution and immediately before dispatch", async () => {
		const h = await proposalHost();
		const preview = await h.service.preview(h.draft, h.ctx);
		if (!preview.ok) throw Error(preview.reason);
		expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
			"ACCEPTED",
		);
		h.ports.role = async () => "reader";
		const execute = {
			...write,
			app: h.current.app,
			subjectId: h.current.subjectId,
			idempotencyKey: "key-2",
			verb: "execute" as const,
			params: { planDigest: h.current.planDigest },
		};
		const ctx = { ...context(h.ctx.now), tenant: h.ctx.tenant };
		expect((await h.service.dispatch(execute, ctx)).reason).toBe("DENIED");
		h.ports.role = async () => "executor";
		h.ports.authorize = async () => {
			h.ports.role = async () => undefined;
			return { allowed: true, reason: "AUTHORIZED" };
		};
		expect((await h.service.dispatch(execute, ctx)).reason).toBe("REVOKED");
		expect(h.calls).toEqual(["review"]);
	});
	it("rejects a changed generation between claim and dispatch", async () => {
		const h = host("executor");
		let generation = 7;
		h.ports.current = async () => ({ ...h.subject, generation: generation++ });
		expect((await h.service.dispatch(request("execute"), h.ctx)).reason).toBe(
			"STALE_PLAN",
		);
		expect(h.calls).toEqual([]);
	});
	it.each([
		[{ app: "other" }, "NOT_FOUND"],
		[{ tenant: "other" }, "NOT_FOUND"],
		[{ version: 4 }, "STALE_PLAN"],
		[{ expiresAt: T0 }, "STALE_PLAN"],
		[{ planDigest: digestOf("old") }, "STALE_PLAN"],
		[{ state: "ready", retrySafe: true }, "CONFLICT"],
		[{ state: "retryable", retrySafe: false }, "CONFLICT"],
		[{ state: "uncertain" }, "UNKNOWN_OUTCOME"],
	] as const)("guards retry for %j", async (patch, reason) => {
		const h = host("executor");
		h.ports.current = async () => ({ ...h.subject, ...patch });
		expect((await h.service.dispatch(request("retry"), h.ctx)).reason).toBe(
			reason,
		);
		expect(h.calls).toEqual([]);
	});
	it.each([
		{ status: "unknown" },
		{ status: "absent", evidenceDigest },
		{ status: "accepted", evidenceDigest: digestOf("other") },
	] as const)("requires matching provider evidence %j", async (evidence) => {
		const h = host("incident-operator");
		h.ports.providerEvidence = async (id) => {
			expect(id).toBe(subjectId);
			return evidence;
		};
		expect(
			(await h.service.dispatch(request("resolve-uncertain"), h.ctx)).reason,
		).toBe("INSUFFICIENT_EVIDENCE");
		expect(h.calls).toEqual([]);
	});
	it("closes the request and nested params and rejects spoofed identity, credentials and program overrides", async () => {
		const h = host("executor");
		const req = request("execute");
		for (const patch of [
			{ actor: "owner" },
			{ tenant: "other" },
			{ unknown: true },
			{ v: undefined },
			{ v: 2 },
			{ expectedVersion: undefined },
			{ expectedVersion: -1 },
			{ idempotencyKey: "" },
			{ idempotencyKey: " " },
			{ idempotencyKey: "x".repeat(129) },
			{ program: "build" },
			{ params: { planDigest, path: "../app" } },
			{ reason: "Bearer synthetic" },
			{ reason: "../app" },
			{ idempotencyKey: "token=synthetic" },
			{ subjectId: "../../entry" },
			{ params: { planDigest: "broken" } },
		])
			expect(
				(await h.handle(post({ ...req, ...patch }), signal))?.status,
				JSON.stringify(patch),
			).toBe(400);
		for (const body of [
			JSON.stringify(req).replace('"v":1', '"v":2,"v":1'),

			"{",
		]) {
			expect((await h.handle(rawPost(body), signal))?.status).toBe(400);
		}
		expect((await h.handle(post(req, "pause"), signal))?.status).toBe(400);
		expect(
			(await h.handle(post({ ...req, verb: "rebuild" }, "rebuild"), signal))
				?.status,
		).toBe(400);
		expect(h.calls).toEqual([]);
		expect(h.append).not.toHaveBeenCalled();
	});
	it("requires a scoped durable operation and rejects substituted response text or decision", async () => {
		const h = host("executor");
		const receipt = await h.service.dispatch(request("execute"), h.ctx);
		expect(parseReleaseActionResponse(receipt)).toEqual(receipt);
		expect(
			parseReleaseActionResponse({ ...receipt, decision: "denied" }),
		).toBeUndefined();
		expect(
			parseReleaseActionResponse({
				...receipt,
				remediation: "Bearer synthetic",
			}),
		).toBeUndefined();
		const missing = { ...receipt };
		delete missing.operationId;
		expect(parseReleaseActionResponse(missing)).toBeUndefined();
		const endpoint = createReleaseActionEndpoint(
			{ dispatch: async () => ({ ...receipt, subjectId: digestOf("other") }) },
			h.time.now,
		);
		expect(
			(await endpoint.invoke("execute", post(request("execute")).body, h.ctx))
				.status,
		).toBe(503);
	});
	it.each([
		["before the claim", 1, 0],
		["after the claim", 2, 2],
	])(
		"names the safe Set of a recovery refused %s, also when it is asked again",
		async (_when, refusedAt, written) => {
			const h = host("incident-operator");
			const safeSetId = `set_${"a".repeat(32)}`;
			const { current } = h.ports;
			let reads = 0;
			const service = createReleaseActionService({
				...h.ports,
				async current(action, ctx) {
					if (++reads >= refusedAt)
						throw new RecoveryRefused(action, safeSetId);
					return current(action, ctx);
				},
			});
			const refused = await service.dispatch(request("recover"), h.ctx);
			expect(refused).toMatchObject({
				decision: "denied",
				reason: "RECOVERY_UNAVAILABLE",
				app,
				subjectId,
				safeSetId,
			});
			expect(parseReleaseActionResponse(refused)).toEqual(refused);
			expect(
				parseReleaseActionResponse({
					...refused,
					reason: "STALE_PLAN",
					remediation: RELEASE_ACTION_REASONS.STALE_PLAN[1],
				}),
			).toBeUndefined();
			expect(await service.dispatch(request("recover"), h.ctx)).toEqual(
				refused,
			);
			expect(h.append).toHaveBeenCalledTimes(written);
			expect(h.calls).toEqual([]);
			const stranger = createReleaseActionService({
				...h.ports,
				role: async () => "executor",
				current: async (action) => {
					throw new RecoveryRefused(action, safeSetId);
				},
			});
			const denied = await stranger.dispatch(
				{ ...request("recover"), idempotencyKey: "stranger" },
				h.ctx,
			);
			expect(denied.reason).toBe("DENIED");
			expect(denied.safeSetId).toBeUndefined();
		},
	);
	it("replays a claimed recovery refusal in its original scope without a safe Set", async () => {
		const h = host("incident-operator");
		const req = request("recover");
		const current = vi
			.spyOn(h.ports, "current")
			.mockResolvedValueOnce(h.subject)
			.mockRejectedValueOnce(new RecoveryRefused(req));
		const refused = await h.service.dispatch(req, h.ctx);
		expect(refused).toMatchObject({
			decision: "denied",
			reason: "RECOVERY_UNAVAILABLE",
			app,
			subjectId,
		});
		expect(refused).not.toHaveProperty("safeSetId");
		h.time.advance(5000);
		const restarted = createReleaseActionService(h.ports);
		expect(await restarted.dispatch(req, h.ctx)).toEqual(refused);
		expect(current).toHaveBeenCalledTimes(2);
		expect(h.append).toHaveBeenCalledTimes(2);
		expect(h.calls).toEqual([]);
	});
	it("binds the endpoint to one strict OpenAPI operation and rejects invalid transport before service", async () => {
		const h = host("executor");
		const dispatch = vi.spyOn(h.service, "dispatch");
		const endpoint = createReleaseActionEndpoint(h.service, h.time.now);
		const req = post(request("execute"));
		expect(endpoint.openapi()).toMatchObject({
			paths: {
				"/v1/cd/actions/{verb}": {
					post: {
						parameters: [{ in: "path", name: "verb", schema: { enum: verbs } }],
						responses: Object.fromEntries(
							[
								200, 202, 400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 503,
							].map((code) => [String(code), expect.anything()]),
						),
					},
				},
			},
		});
		expect(
			(await endpoint.invoke("execute", new Uint8Array(65537), h.ctx)).status,
		).toBe(413);
		expect(
			(
				await endpoint.invoke("execute", req.body, {
					...h.ctx,
					signal: AbortSignal.abort(),
				})
			).status,
		).toBe(503);
		expect(
			(
				await endpoint.invoke(
					"execute",
					post({ ...request("execute"), reason: "Bearer synthetic" }).body,
					h.ctx,
				)
			).status,
		).toBe(400);
		expect((await h.handle({ ...req, headers: {} }, signal))?.status).toBe(415);
		expect(endpoint.error("METHOD_NOT_ALLOWED")).toMatchObject({
			status: 405,
			headers: { allow: "POST" },
		});
		expect(endpoint.error("THROTTLED").status).toBe(429);
		expect(dispatch).not.toHaveBeenCalled();
	});
	it("mounts authenticated POST separately and sanitizes all documented reasons", async () => {
		const h = host("executor");
		const req = post(request("execute"));
		expect(await h.handle({ ...req, method: "GET" }, signal)).toBeUndefined();
		expect(
			await h.handle({ ...req, path: "/v1/cd/feed" }, signal),
		).toBeUndefined();
		expect(
			(
				await createReleaseActionHandler(h.service, async () => undefined)(
					req,
					signal,
				)
			)?.status,
		).toBe(401);
		expect(
			(
				await h.handle(
					post(request("inspect-source"), "inspect-source"),
					signal,
				)
			)?.status,
		).toBe(200);
		expect((await h.handle(req, signal))?.status).toBe(202);
		expect(
			(await h.handle(post(request("approve"), "approve"), signal))?.status,
		).toBe(403);
		for (const [status, remedy] of Object.values(RELEASE_ACTION_REASONS)) {
			expect([
				200, 202, 400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 503,
			]).toContain(status);
			expect(remedy.length).toBeGreaterThan(15);
			expect(remedy).not.toMatch(/Bearer|token=|password|https?:/i);
		}
	});
});

describe("reviewed release submission", () => {
	async function queued(verb: "execute" | "recover" = "execute") {
		const h = host(verb === "execute" ? "executor" : "incident-operator");
		const { store, api, accessState, ctx, prepare, clock } = releaseWorld();
		const { id, plan, targetId: target } = await prepare();
		const { tenant, app } = plan;
		const issuer = { ...ctx, principal: h.ctx.principal };
		const subject = {
			...h.subject,
			tenant,
			app,
			subjectId: id,
			planDigest: plan.planDigest,
			generation: plan.generation,
			targetId: target,
			operation: "deploy",
			expiresAt: plan.expiresAt,
		};
		const input = {
			...write,
			verb,
			app,
			subjectId: id,
			params: { planDigest: plan.planDigest },
		};
		const admit = vi.fn(async (command: ReleaseActionIntent) => {
			const claim = await createPlanGeneration(store, tenant, app).claim(
				plan,
				issuer,
			);
			expect(claim.accepted).toBe(true);
			return {
				ok: true as const,
				value: [plan.planDigest, command.operationId, evidenceDigest],
			};
		});
		const ports: ReleaseActionPorts = {
			...h.ports,
			tenant,
			journal: store,
			current: async () => subject,
			controller: { ...h.ports.controller, admit },
		};
		function controller(
			holderId = "worker",
			valid = true,
			content?: Parameters<typeof createReleaseContinuation>[0]["content"],
		) {
			return createReleaseContinuation({
				...(content && { content }),
				tenant,
				app,
				store,
				ports,
				holderId,
				restore: async (identity) =>
					valid && identity === targetId ? issuer.principal : undefined,
			});
		}
		const submit = () =>
			createReleaseActionService({
				...ports,
				controller: {
					dispatch: (command, c) => controller().submit(command, c, targetId),
				},
			});
		const read = async (id: string | undefined) =>
			json(await api.handle(get(`/v1/cd/operations/${id}`), signal));
		return {
			h,
			ports,
			controller,
			submit,
			issuer,
			input,
			ctx,
			store,
			subject,
			clock,
			read,
			accessState,
			admit,
		};
	}
	it.each(["execute", "recover"] as const)(
		"commits %s before any effect and accepts one worker after restart",
		async (verb) => {
			const q = await queued(verb);
			const {
				submit,
				input,
				issuer,
				controller,
				ctx,
				h,
				store,
				read,
				accessState,
			} = q;
			const receipt = await submit().dispatch(input, issuer);
			expect(receipt.reason).toBe("ACCEPTED");
			expect(receipt.operationId).toBe(receipt.evidenceRefs[1]);
			expect(await submit().dispatch(input, issuer)).toEqual(receipt);
			expect(
				(await submit().dispatch({ ...input, idempotencyKey: "other" }, issuer))
					.reason,
			).toBe("CONFLICT");
			expect(q.admit).toHaveBeenCalledTimes(1);
			expect(h.calls).toEqual([]);
			const schedule = store.log.find(
				(entry) => entry.event.type === "release.ObservationScheduled",
			);
			expect(JSON.stringify(schedule?.event.data)).not.toMatch(
				/Review release|key-1/,
			);
			const pending = await read(receipt.operationId);
			expect(pending.value).toMatchObject({
				state: "running",
				stateVersion: 1,
				action: "deploy",
				operationId: receipt.operationId,
				planId: input.params.planDigest,
				desired: [
					{ rolloutStatus: "PENDING", operationId: receipt.operationId },
				],
				reasons: [],
			});
			expect(pending.value.observed).toBeUndefined();
			expect(pending.value.evidenceDigest).toBeUndefined();
			accessState.apps = ["elsewhere"];
			expect((await read(receipt.operationId)).ok).toBe(false);
			await Promise.all([controller("a").tick(ctx), controller("b").tick(ctx)]);
			await controller().tick(ctx);
			expect(h.calls).toEqual(["dispatch"]);
			expect(h.commands[0]).toMatchObject({
				operationId: receipt.operationId,
				request: { verb },
			});
			expect(await submit().dispatch(input, issuer)).toEqual(receipt);
		},
	);
	it("restores only the accepted issuer for agent reads and discards a grant if work advances", async () => {
		const q = await queued();
		const releaseId = parseDigest(q.subject.subjectId);
		if (!releaseId) throw new Error("Missing release");
		const agent = {
			...q.ctx,
			principal: { kind: "agent" as const, id: "device" },
		};
		const scope: ReleaseContentRequest = {
			tenant: q.ctx.tenant,
			releaseId,
			reconcilerId: agent.principal.id,
			campId: "west",
			setId: "set_west0001",
			buildId: digestOf("build"),
			keyThumbprint: digestOf("key"),
			path: "index.html",
			size: 5,
			digest: digestOf("member"),
			offset: 0,
			length: 5,
		};
		let advance = false;
		const content = vi.fn<
			NonNullable<Parameters<typeof createReleaseContinuation>[0]["content"]>
		>(async (command, selection, ctx) => {
			expect(ctx.principal).toEqual(q.issuer.principal);
			expect(selection).toEqual(scope);
			if (advance) await q.controller().tick(q.ctx);
			return {
				planDigest: command.subject.planDigest,
				decision: {
					allowed: true,
					reason: "AUTHORIZED",
					decisionId: evidenceDigest,
				},
				expiresAt: command.subject.expiresAt,
				files: [selection],
				retention: { digests: [selection.digest] },
			};
		});
		const worker = q.controller("reader", true, content);
		q.store.beforeAppend = async (_, events) => {
			if (events[0]?.type === "release.CommandDecided")
				expect(await worker.authorizeContent(scope, agent)).toBeUndefined();
		};
		expect((await q.submit().dispatch(q.input, q.issuer)).reason).toBe(
			"ACCEPTED",
		);
		const count = q.store.log.length;
		expect(await worker.authorizeContent(scope, q.issuer)).toBeUndefined();
		for (const changed of [
			{ tenant: "other" },
			{ reconcilerId: "other" },
			{ releaseId: digestOf("other") },
		])
			expect(
				await worker.authorizeContent({ ...scope, ...changed }, agent),
			).toBeUndefined();
		expect(
			await q
				.controller("revoked", false, content)
				.authorizeContent(scope, agent),
		).toBeUndefined();
		const { role, authorize } = q.ports;
		q.ports.role = async () => "reader";
		expect(await worker.authorizeContent(scope, agent)).toBeUndefined();
		q.ports.role = role;
		q.ports.authorize = async () => ({ allowed: false, reason: "REVOKED" });
		expect(await worker.authorizeContent(scope, agent)).toBeUndefined();
		q.ports.authorize = authorize;
		expect(content).not.toHaveBeenCalled();
		expect(await worker.authorizeContent(scope, agent)).toMatchObject({
			planDigest: q.subject.planDigest,
		});
		expect(q.store.log).toHaveLength(count);
		expect(q.h.calls).toEqual([]);
		advance = true;
		expect(await worker.authorizeContent(scope, agent)).toBeUndefined();
		expect(await worker.authorizeContent(scope, agent)).toBeUndefined();
		expect(content).toHaveBeenCalledTimes(2);
		expect(q.h.calls).toEqual(["dispatch"]);
	});
	it("does not dispatch a journaled proposal without its committed acceptance", async () => {
		const q = await queued();
		q.store.beforeAppend = async (_, events) => {
			if (events[0]?.type !== "release.CommandDecided") return;
			await q.controller().tick(q.ctx);
			throw new Error("decision store unavailable");
		};
		const receipt = await q.submit().dispatch(q.input, q.issuer);
		expect(receipt.reason).toBe("UNKNOWN_OUTCOME");
		await q.controller().tick(q.ctx);
		expect(q.h.calls).toEqual([]);
		expect((await q.read(receipt.operationId)).ok).toBe(false);
	});
	it("refuses work before scheduling if the controller cannot admit the plan", async () => {
		const q = await queued();
		q.ports.controller = { dispatch: q.ports.controller.dispatch };
		const receipt = await q.submit().dispatch(q.input, q.issuer);
		expect(receipt.reason).toBe("UNAVAILABLE");
		expect(
			q.store.log.some(
				(row) => row.event.type === "release.ObservationScheduled",
			),
		).toBe(false);
		expect(q.h.calls).toEqual([]);
	});
	it("requires a new authorized submission to continue a revoked operation", async () => {
		const q = await queued();
		const first = await q.submit().dispatch(q.input, q.issuer);
		await q.controller("worker", false).tick(q.ctx);
		expect(await q.submit().dispatch(q.input, q.issuer)).toEqual(first);
		await q.controller().tick(q.ctx);
		expect(q.h.calls).toEqual([]);
		q.ports.controller.admit = async ({ subject, operationId }) => ({
			ok: true,
			value: [subject.planDigest, operationId, evidenceDigest],
		});
		const renewed = await q
			.submit()
			.dispatch({ ...q.input, idempotencyKey: "renewed" }, q.issuer);
		expect(renewed.operationId).toBe(first.operationId);
		expect((await q.read(first.operationId)).value).toMatchObject({
			state: "running",
			stateVersion: 3,
			reasons: [],
		});
		await q.controller().tick(q.ctx);
		expect(q.h.calls).toEqual(["dispatch"]);
	});
	const checks = ["restore", "role", "current", "authorize"] as const;
	async function interruptedCheck(
		check: (typeof checks)[number],
		fail: () => void,
	) {
		const q = await queued();
		const receipt = await q.submit().dispatch(q.input, q.issuer);
		const { ports } = q;
		const faulty: ReleaseActionPorts = {
			...ports,
			async role(...args) {
				if (check === "role") fail();
				return ports.role(...args);
			},
			async current(...args) {
				if (check === "current") fail();
				return ports.current(...args);
			},
			async authorize(...args) {
				if (check === "authorize") fail();
				return ports.authorize(...args);
			},
		};
		const { tenant, app } = q.subject;
		const worker = createReleaseContinuation({
			tenant,
			app,
			store: q.store,
			ports: faulty,
			holderId: "interrupted",
			async restore() {
				if (check === "restore") fail();
				return q.issuer.principal;
			},
		});
		return { q, receipt, worker };
	}
	it.each(checks)(
		"rechecks a release whose %s check failed instead of revoking it",
		async (check) => {
			const { q, receipt, worker } = await interruptedCheck(check, () => {
				throw Error("directory offline");
			});
			await expect(worker.tick(q.ctx)).rejects.toMatchObject({
				reason: "AUTHORITY_UNAVAILABLE",
				detail: "Error: directory offline",
			});
			expect((await q.read(receipt.operationId)).value).toMatchObject({
				state: "running",
				reasons: [],
			});
			expect(q.h.calls).toEqual([]);
			await q.controller().tick(q.ctx);
			expect(q.h.calls).toEqual(["dispatch"]);
		},
	);
	it.each(checks)(
		"resumes a release cancelled during its %s check",
		async (check) => {
			const stop = new AbortController();
			const { q, receipt, worker } = await interruptedCheck(check, () =>
				stop.abort(),
			);
			await worker.tick({ ...q.ctx, signal: stop.signal });
			expect((await q.read(receipt.operationId)).value).toMatchObject({
				state: "running",
				reasons: [],
			});
			expect(q.h.calls).toEqual([]);
			await q.controller().tick(q.ctx);
			expect(q.h.calls).toEqual(["dispatch"]);
		},
	);
	it("resumes a release cancelled after its run was claimed", async () => {
		const q = await queued();
		await q.submit().dispatch(q.input, q.issuer);
		const stop = new AbortController();
		q.store.beforeAppend = (_, events) => {
			if (events[0]?.type === "release.ObservationRunning") stop.abort();
		};
		await q.controller().tick({ ...q.ctx, signal: stop.signal });
		expect(q.h.calls).toEqual([]);
		q.store.beforeAppend = undefined;
		await q.controller().tick(q.ctx);
		expect(q.h.calls).toEqual(["dispatch"]);
	});
	it("stops a release that could not be checked before its plan expired", async () => {
		const { q, receipt, worker } = await interruptedCheck("current", () => {
			throw Error("private plan");
		});
		q.clock.advance(q.subject.expiresAt - q.ctx.now());
		await worker.tick(q.ctx);
		const view = await q.read(receipt.operationId);
		expect(view.value).toMatchObject({
			state: "cancelled",
			reasons: ["STALE_PLAN"],
		});
		expect(JSON.stringify(view)).not.toContain("private plan");
		expect(q.h.calls).toEqual([]);
	});
	it.each(["AUTHORITY_UNAVAILABLE", "CANCELLED"] as const)(
		"continues after a dispatch that ended as %s before it sent anything",
		async (reason) => {
			const q = await queued();
			await q.submit().dispatch(q.input, q.issuer);
			const { dispatch } = q.ports.controller;
			q.ports.controller.dispatch = async () =>
				refuse(reason, "Not checked", "Submit again");
			const tick = q.controller().tick(q.ctx);
			if (reason === "CANCELLED") await tick;
			else await expect(tick).rejects.toMatchObject({ reason });
			q.ports.controller.dispatch = dispatch;
			await q.controller().tick(q.ctx);
			expect(q.h.calls).toEqual(["dispatch"]);
		},
	);
	it.each(["revoked", "drift", "budget", "unknown", "crash"])(
		"projects terminal %s and never resends the write",
		async (mode) => {
			const q = await queued();
			const { controller, ctx, submit, store, read, h } = q;
			const receipt = await submit().dispatch(q.input, q.issuer);
			if (mode === "drift") q.subject.generation++;
			if (mode === "budget")
				q.ports.authorize = async () => ({ allowed: false, reason: "REVOKED" });
			if (mode === "unknown")
				q.ports.controller.dispatch = async () => {
					h.calls.push("dispatch");
					throw Error("private provider error");
				};
			if (mode === "crash")
				store.beforeAppend = (_, events) => {
					if (events[0]?.type === "release.ObservationStopped")
						throw Error("lost write result");
				};
			const work = controller("first", mode !== "revoked").tick(ctx);
			if (mode === "crash")
				await expect(work).rejects.toThrow("lost write result");
			else await work;
			store.beforeAppend = undefined;
			await controller().tick(ctx);
			q.clock.advance(120001);
			await controller().tick(ctx);
			await controller().tick(ctx);
			const uncertain = mode === "unknown" || mode === "crash";
			expect(h.calls).toEqual(uncertain ? ["dispatch"] : []);
			const view = await read(receipt.operationId);
			expect(view.value).toMatchObject({
				state: uncertain ? "uncertain" : "cancelled",
				stateVersion: 2,
				reasons: [
					uncertain
						? "UNKNOWN_OUTCOME"
						: mode === "drift"
							? "STALE_PLAN"
							: "REVOKED",
				],
			});
			expect(JSON.stringify(view)).not.toContain("private provider error");
		},
	);
	it.each([
		["proves nothing was sent", async () => true, "NOT_STARTED"],
		["cannot prove it", async () => false, "UNKNOWN_OUTCOME"],
		[
			"cannot be read",
			async () => {
				throw Error("journal unavailable");
			},
			"UNKNOWN_OUTCOME",
		],
	] as const)(
		"records a killed run once its lease ends when the journal %s",
		async (_case, unsent, rolloutStatus) => {
			const q = await queued();
			const { h, store, ctx, controller } = q;
			const receipt = await q.submit().dispatch(q.input, q.issuer);
			q.ports.controller.dispatch = async () => {
				h.calls.push("dispatch");
				throw Error("killed");
			};
			q.ports.controller.unsent = unsent;
			store.beforeAppend = (_, events) => {
				if (events[0]?.type === "release.ObservationStopped")
					throw Error("killed");
			};
			await expect(controller().tick(ctx)).rejects.toThrow("killed");
			store.beforeAppend = undefined;
			await controller().tick(ctx);
			expect(
				(await q.read(receipt.operationId)).value.desired[0].rolloutStatus,
			).toBe("PENDING");

			q.clock.advance(120001);
			await controller().tick(ctx);
			await controller().tick(ctx);

			const started = rolloutStatus === "UNKNOWN_OUTCOME";
			const view = await q.read(receipt.operationId);
			expect(view.value).toMatchObject({
				state: started ? "uncertain" : "cancelled",
				reasons: [started ? "UNKNOWN_OUTCOME" : "STALE_PLAN"],
				desired: [{ rolloutStatus }],
			});
			expect(keepSetCommand(view.value.desired[0])).toBeUndefined();
			const again = { ...q.input, idempotencyKey: "again" };
			expect((await q.submit().dispatch(again, q.issuer)).decision).not.toBe(
				"accepted",
			);
			expect(h.calls).toEqual(["dispatch"]);
		},
	);
	const setId = "set_0123456789abcdef";
	async function interrupted(
		q: Awaited<ReturnType<typeof queued>>,
		{ camp = "eu", tenant = q.ctx.tenant, started = true } = {},
	) {
		const { store, ctx } = q;
		const scope = { tenant: ctx.tenant, actor: ctx.principal };
		const receipt = await q.submit().dispatch(q.input, q.issuer);
		const digest = `sha256:${"a".repeat(64)}`;
		const pending = await q.read(receipt.operationId);
		const [step] = pending.value.desired;
		expect(step.currentSetId).toBeUndefined();
		if (started)
			await store.append(
				`cd-operation-${step.operationId}`,
				[
					{
						type: "release.OperationIntent",
						data: {
							targetId: step.targetId,
							operationId: step.operationId,
							planDigest: pending.value.planId,
							approvedGeneration: q.subject.generation,
							stepId: step.stepId,
							action: "deploy",
							fence: "1",
							requestDigest: proof,
						},
					},
				],
				{ ...scope, expectedSeq: 0 },
			);
		await store.append(
			CD_STREAMS.campSpec(camp),
			[
				{
					type: CD_EVENTS.SetCreated,
					data: encodeSet(
						create(SetRecordSchema, {
							schemaVersion: SET_SCHEMA,
							setId,
							tenant,
							campId: "eu",
							buildId: digest,
							planHash: digest,
							contentHash: digest,
							resolvedSetDigest: digest,
							resolvedSetBytes: 1n,
							origin: SetOrigin.PROMOTION,
							gateDecisionId: "gate_1",
							createdAt: new Date(ctx.now()).toISOString(),
						}),
					),
				},
			],
			{ ...scope, expectedSeq: 0 },
		);
		q.ports.controller.dispatch = async () => {
			throw Error("lost result");
		};
		await q.controller().tick(ctx);
		const read = async () =>
			(await q.read(receipt.operationId)).value.desired[0];
		const change = (type: string, promotionId: string) =>
			store.append(
				CD_STREAMS.promotion(promotionId),
				[{ type, data: { promotionId, targetCampIds: ["eu"] } }],
				{ ...scope, expectedSeq: 0 },
			);
		return { read, change, planId: pending.value.planId, scope };
	}
	it.each([
		["the Camp's own journal", {}, setId],
		["a record for another tenant", { tenant: "elsewhere" }, undefined],
		["another Camp's journal", { camp: "us" }, undefined],
		["a step that never started", { started: false }, undefined],
	])(
		"names the Set to keep after an unknown outcome from %s",
		async (_source, options, currentSetId) => {
			const { read } = await interrupted(await queued(), options);

			const step = await read();

			expect(step).toMatchObject({
				campId: "eu",
				rolloutStatus: "UNKNOWN_OUTCOME",
			});
			expect(step.currentSetId).toBe(currentSetId);
			expect(keepSetCommand(step)).toBe(
				currentSetId &&
					`hobo cd rollback --camp eu --to ${setId} --reason unknown-outcome --idempotency-key keep-${step.operationId}`,
			);
		},
	);
	it.each([
		["a rollback", CD_EVENTS.EnvPromoteRolledBack],
		["a newer promotion", CD_EVENTS.EnvPromoteRequested],
	])("stops naming the Set once %s changed the Camp", async (_by, type) => {
		const q = await queued();
		const { read, change, planId } = await interrupted(q);
		await change(
			CD_EVENTS.EnvPromoteRequested,
			promotionIdFor(q.ctx.tenant, planId),
		);
		expect((await read()).currentSetId).toBe(setId);

		await change(type, "promotion_other");

		expect(await read()).toMatchObject({ rolloutStatus: "UNKNOWN_OUTCOME" });
		expect((await read()).currentSetId).toBeUndefined();
	});
	it("keeps the way out visible when the stopped plan is paused", async () => {
		const q = await queued();
		const { read, planId, scope } = await interrupted(q);

		await q.store.append(
			`cd-release-rollout-${sha256Digest(Buffer.from(JSON.stringify([q.ctx.tenant, planId])))}`,
			[
				{
					type: "release.ControlChanged",
					data: { planDigest: planId, paused: true },
				},
			],
			{ ...scope, expectedSeq: 0 },
		);

		expect(await read()).toMatchObject({
			rolloutStatus: "UNKNOWN_OUTCOME",
			currentSetId: setId,
		});
	});
});

it.each([
	{ campId: "eu; rm -rf ." },
	{ campId: "--help" },
	{ campId: "$(id)" },
	{ campId: "eu production" },
	{ currentSetId: "$(id)" },
	{ operationId: "sha256:1" },
	{ operationId: undefined },
])("offers no command for %j", (unsafe) => {
	expect(
		keepSetCommand({
			campId: "eu",
			currentSetId: "set_0123456789abcdef",
			operationId: `sha256:${"a".repeat(64)}`,
			rolloutStatus: "UNKNOWN_OUTCOME",
			...unsafe,
		}),
	).toBeUndefined();
});

describe("reviewed release continuation", () => {
	const driver = (h: ReturnType<typeof host>, valid = true) =>
		createReleaseContinuation({
			tenant: TENANT,
			app,
			store: h.journal,
			ports: h.ports,
			holderId: "test",
			restore: async (authority) =>
				valid && authority === targetId ? h.ctx.principal : undefined,
		});
	async function issued() {
		const h = host("executor");
		const accepted = await h.service.dispatch(request("execute"), h.ctx);
		expect(accepted.reason).toBe("ACCEPTED");
		const command = h.commands[0];
		if (!command) throw new Error("No accepted plan");
		await driver(h).record(command, h.ctx, targetId, true);
		return { h, command };
	}
	it("resumes the exact accepted operation after restart and stops on convergence", async () => {
		const { h, command } = await issued();
		const { dispatch } = h.ports.controller;
		const advance = vi
			.spyOn(h.ports.controller, "dispatch")
			.mockImplementationOnce(async (c, ctx) => ({
				...(await dispatch(c, ctx)),
				pending: true,
			}));
		await driver(h).tick(h.ctx);
		await driver(h).tick(h.ctx);
		await driver(h).tick(h.ctx);
		expect(advance.mock.calls.map(([c]) => c.operationId)).toEqual([
			command.operationId,
			command.operationId,
		]);
	});
	it("never resumes revoked, expired or superseded work", async () => {
		for (const reason of ["revoke", "drift", "pause", "expire", "unknown"]) {
			const { h, command } = await issued();
			if (reason === "drift")
				h.ports.current = async () => ({
					...command.subject,
					targetId: evidenceDigest,
				});
			if (reason === "pause")
				h.ports.current = async () => ({ ...command.subject, state: "paused" });
			if (reason === "expire")
				h.ports.current = async () => ({ ...command.subject, expiresAt: T0 });
			if (reason === "unknown")
				await driver(h).record(
					{ ...command, requestDigest: targetId },
					h.ctx,
					targetId,
					true,
				);
			await driver(h, reason !== "revoke").tick(h.ctx);
			await driver(h).tick(h.ctx);
			expect(h.commands, reason).toHaveLength(1);
		}
	});
});

it("previews a redacted, credential-free command and rechecks its exact inputs before review", async () => {
	const h = await proposalHost();
	const preview = await h.service.preview(h.draft, h.ctx);
	if (!preview.ok) throw Error(preview.reason);
	expect(preview.context).toMatchObject({
		planDigest: h.current.planDigest,
		targetId: h.current.targetId,
		generation: 0,
		recovery: "restore",
		operation: "deploy",
		pendingApprovals: 1,
		promotions: h.snapshot.promotions,
		verification: h.snapshot.current.assignments[0]?.evidenceDigests,
	});
	expect(JSON.stringify(preview)).not.toMatch(
		/private-version|team-a|private-operator|secretVersion|account|resourceId/,
	);
	expect(h.append).not.toHaveBeenCalled();
	expect(h.calls).toEqual([]);
	expect((await h.service.dispatch(h.draft, h.ctx)).reason).toBe("STALE_PLAN");
	h.snapshot.observed.revision = "changed";
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"STALE_PLAN",
	);
	h.snapshot.observed.revision = "3.0.0";
	h.snapshot.pendingApprovals = 2;
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"STALE_PLAN",
	);
	h.snapshot.pendingApprovals = 1;
	h.ports.authorize = async () => {
		h.evidence.trusted = false;
		return { allowed: true, reason: "AUTHORIZED" };
	};
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"UNTRUSTED_PUBLISHER",
	);
	expect(h.calls).toEqual([]);
});

it("denies wrong scopes, builds, invalid evidence and drift without reading target credentials", async () => {
	const h = await proposalHost();
	const preview = () => h.service.preview(h.draft, h.ctx);
	expect(
		await h.service.preview(h.draft, { ...h.ctx, tenant: "other" }),
	).toEqual({ ok: false, reason: "DENIED" });
	expect(await h.service.preview(request("execute"), h.ctx)).toEqual({
		ok: false,
		reason: "INVALID_REQUEST",
	});
	h.evidence.buildRequired = true;
	expect(await preview()).toEqual({ ok: false, reason: "BUILD_REQUIRED" });
	h.evidence.buildRequired = false;
	h.evidence.compatible = false;
	expect(await preview()).toEqual({ ok: false, reason: "INCOMPATIBLE" });
	h.evidence.compatible = true;
	h.snapshot.observed.targetId = digestOf("other");
	expect(await preview()).toEqual({ ok: false, reason: "WRONG_TARGET" });
	h.snapshot.observed.targetId = h.current.targetId;
	h.current.generation++;
	expect(await preview()).toEqual({ ok: false, reason: "STALE_PLAN" });
	h.current.generation--;
	h.current.planDigest = digestOf("changed policy");
	expect(await preview()).toEqual({ ok: false, reason: "STALE_PLAN" });
	expect(h.append).not.toHaveBeenCalled();
	expect(h.calls).toEqual([]);
});

it("requires a recoverable target and current visibility before exposing any proposal context", async () => {
	const h = await proposalHost("unavailable");
	expect(await h.service.preview(h.draft, h.ctx)).toEqual({
		ok: false,
		reason: "RECOVERY_UNAVAILABLE",
	});
	const reads = h.ports.proposals;
	if (!reads) throw Error("Missing fixture reads");
	const snapshot = vi.spyOn(reads, "snapshot");
	reads.mayRead = async () => false;
	expect(await h.service.preview(h.draft, h.ctx)).toEqual({
		ok: false,
		reason: "DENIED",
	});
	expect(snapshot).not.toHaveBeenCalled();
	expect(h.append).not.toHaveBeenCalled();
});

it("submits only the projected command through the existing HTTP review operation and replays it once", async () => {
	const h = await proposalHost();
	const handle = createReleaseActionHandler(
		h.service,
		async () => h.ctx,
		h.ctx.now,
	);
	const preview = await h.service.preview(h.draft, h.ctx);
	if (!preview.ok) throw Error(preview.reason);
	expect((await handle(post(h.draft, "propose"), signal))?.status).toBe(409);
	const accepted = await handle(post(preview.command, "propose"), signal);
	expect(accepted?.status).toBe(202);
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"ACCEPTED",
	);
	expect(h.calls).toEqual(["review"]);
	expect(h.commands[0]?.request).toEqual(preview.command);
	expect(h.append).toHaveBeenCalledTimes(2);
});
