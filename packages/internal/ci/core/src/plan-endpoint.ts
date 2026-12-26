import {
	type HttpTransport,
	type PlanAdmissionDecision,
	type PlanAdmissionRequest,
	type PlannedUsage,
	parseTenantId,
} from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";
import type { JsonValue } from "@hobo/core/json";
import { isLoopbackHost } from "@hobo/core/loopback";
import { z } from "zod";
import {
	checkCiPlanAdmitRequest,
	checkCiPlanAllowed,
	checkCiPlanDenied,
	checkCiPlanRelease,
	checkCiPlanReleased,
	checkCiPlanSettled,
	checkCiPlanSettlement,
	checkCiPlanSpent,
} from "./_generated/cue/ci/parse.js";
import type {
	CiPlanAdmitRequest,
	CiPlanAllowed,
	CiPlanDenied,
	CiPlanRelease,
	CiPlanReleased,
	CiPlanSettled,
	CiPlanSettlement,
	CiPlanSpent,
} from "./_generated/cue/ci/types.js";
import {
	CI_COMPUTE,
	CI_EGRESS,
	type CiTenantPlan,
	type SettledCiPlan,
	settleCiPlan,
} from "./tenant-plan.js";

export type { CiPlanSettlement } from "./_generated/cue/ci/types.js";

export const CI_PLAN_PATH = "/v1/ci/plan";
export const CI_PLAN_ANSWER_MS = 5_000;
export const CI_PLAN_PAUSE_MS = 30_000;
export const CI_PLAN_MAX_BYTES = 16_384;

type CiPlanAnswer =
	| CiPlanAllowed
	| CiPlanDenied
	| CiPlanSpent
	| CiPlanSettled
	| CiPlanReleased;

export type CiPlanEndpointRequest = Readonly<{
	method: string;
	path: string;
	authorization: string | undefined;
	body: string;
}>;

export type CiPlanEndpointResponse = Readonly<{
	status: 200 | 400 | 401 | 404 | 405 | 413 | 503;
	body?: string;
}>;

export type CiPlanEndpoint = (
	request: CiPlanEndpointRequest,
) => Promise<CiPlanEndpointResponse>;

export class CiPlanUnavailableError extends Error {
	readonly code = "plan-unavailable";
	constructor(message: string) {
		super(message);
		this.name = "CiPlanUnavailableError";
	}
}

export class CiPlanRejectedError extends CiPlanUnavailableError {
	constructor(operation: string, status: 400 | 413) {
		super(`the plan host rejected this ${operation} with HTTP ${status}`);
		this.name = "CiPlanRejectedError";
	}
}

export class CiPlanSpentError extends Error {
	readonly code = "admission-released";
	constructor() {
		super("the plan already metered and released this work");
		this.name = "CiPlanSpentError";
	}
}

const Spent = z.object({ code: z.literal("admission-released") });

function parsed(body: string): JsonValue | undefined {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

async function admit(
	plan: CiTenantPlan,
	asked: CiPlanAdmitRequest,
): Promise<CiPlanAnswer> {
	const usage: PlannedUsage[] = [
		{ ...CI_COMPUTE, quantity: asked.computeSeconds },
	];
	if (asked.egressGb > 0)
		usage.push({ ...CI_EGRESS, quantity: asked.egressGb });
	try {
		return await plan.admission.admit({
			tenantId: parseTenantId(asked.tenantId),
			admissionKey: asked.admissionKey,
			at: asked.at,
			usage,
			attribution: { run: asked.run },
		});
	} catch (error) {
		if (Spent.safeParse(error).success) return { verdict: "spent" };
		throw error;
	}
}

function answerFor(
	plan: CiTenantPlan,
	operation: string,
	body: JsonValue | undefined,
): (() => Promise<CiPlanAnswer>) | "invalid" | "unknown" {
	switch (operation) {
		case "admit": {
			const asked = checkCiPlanAdmitRequest(body);
			return asked.ok ? () => admit(plan, asked.value) : "invalid";
		}
		case "settle": {
			const asked = checkCiPlanSettlement(body);
			return asked.ok
				? async () => {
						await settleCiPlan(plan, asked.value);
						return { settled: true };
					}
				: "invalid";
		}
		case "release": {
			const asked = checkCiPlanRelease(body);
			return asked.ok
				? async () => ({
						released: await plan.admission.release({
							tenantId: parseTenantId(asked.value.tenantId),
							admissionKey: asked.value.admissionKey,
						}),
					})
				: "invalid";
		}
		default:
			return "unknown";
	}
}

export function createCiPlanEndpoint(options: {
	readonly plan: CiTenantPlan;
	readonly token: string;
	readonly onFailure: (operation: string, message: string) => void;
}): CiPlanEndpoint {
	if (options.token.length < 32)
		throw new Error("the CI plan token needs at least 32 characters");
	const bearer = `Bearer ${options.token}`;
	return async ({ method, path, authorization, body }) => {
		if (!constantTimeEqual(authorization ?? "", bearer)) return { status: 401 };
		if (!path.startsWith(`${CI_PLAN_PATH}/`)) return { status: 404 };
		if (method !== "POST") return { status: 405 };
		if (Buffer.byteLength(body) > CI_PLAN_MAX_BYTES) return { status: 413 };
		const operation = path.slice(CI_PLAN_PATH.length + 1);
		const answer = answerFor(options.plan, operation, parsed(body));
		if (answer === "unknown") return { status: 404 };
		if (answer === "invalid") return { status: 400 };
		try {
			return { status: 200, body: JSON.stringify(await answer()) };
		} catch (error) {
			options.onFailure(
				operation,
				error instanceof Error ? error.message : "the plan failed",
			);
			return { status: 503 };
		}
	};
}

function planned(
	usage: PlanAdmissionRequest["usage"],
	kind: typeof CI_COMPUTE | typeof CI_EGRESS,
): number {
	return usage
		.filter((item) => item.eventType === kind.eventType)
		.reduce((sum, item) => sum + item.quantity, 0);
}

function admitRequest(request: PlanAdmissionRequest): CiPlanAdmitRequest {
	const foreign = request.usage.find(
		(item) =>
			![CI_COMPUTE, CI_EGRESS].some(
				(kind) => kind.eventType === item.eventType && kind.unit === item.unit,
			),
	);
	if (foreign)
		throw new Error(`the CI plan endpoint does not admit ${foreign.eventType}`);
	return {
		tenantId: request.tenantId,
		admissionKey: request.admissionKey,
		run: request.attribution?.run ?? request.admissionKey,
		at: request.at,
		computeSeconds: planned(request.usage, CI_COMPUTE),
		egressGb: planned(request.usage, CI_EGRESS),
	};
}

function planOrigin(value: string): string {
	const url = URL.parse(value);
	const secure =
		url?.protocol === "https:" ||
		(url?.protocol === "http:" && isLoopbackHost(url.host, Number(url.port)));
	if (!url || !secure || value.replace(/\/$/u, "") !== url.origin)
		throw new Error("the CI plan origin must be an https origin");
	return url.origin;
}

export function createCiPlanClient(options: {
	readonly origin: string;
	readonly token: string;
	readonly http: HttpTransport;
	readonly nowMs: () => number;
}): SettledCiPlan {
	const { token, http, nowMs } = options;
	const origin = planOrigin(options.origin);
	const pausedUntil = new Map<string, number>();

	async function ask(
		operation: "admit" | "settle" | "release",
		body: CiPlanAdmitRequest | CiPlanSettlement | CiPlanRelease,
	): Promise<JsonValue | undefined> {
		const response = await http({
			method: "POST",
			url: `${origin}${CI_PLAN_PATH}/${operation}`,
			headers: {
				accept: "application/json",
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(body),
			timeoutMs: CI_PLAN_ANSWER_MS,
			maxResponseBytes: CI_PLAN_MAX_BYTES,
		}).catch(() => {
			throw new CiPlanUnavailableError("the plan host did not answer");
		});
		if (response.status === 400 || response.status === 413)
			throw new CiPlanRejectedError(operation, response.status);
		if (response.status !== 200)
			throw new CiPlanUnavailableError(
				`the plan host answered HTTP ${response.status} to ${operation}`,
			);
		return parsed(response.body);
	}

	const unusable = (operation: string) =>
		new CiPlanUnavailableError(
			`the plan host sent an unusable answer to ${operation}`,
		);

	async function decide(
		asked: CiPlanAdmitRequest,
	): Promise<PlanAdmissionDecision | undefined> {
		const answer = await ask("admit", asked);
		for (const check of [checkCiPlanAllowed, checkCiPlanDenied]) {
			const decision = check(answer);
			if (decision.ok) return decision.value;
		}
		if (checkCiPlanSpent(answer).ok) return undefined;
		throw unusable("admit");
	}

	return {
		admission: {
			async admit(request) {
				const { tenantId } = request;
				const asked = admitRequest(request);
				if (nowMs() < (pausedUntil.get(tenantId) ?? 0))
					throw new CiPlanUnavailableError(
						"the plan host did not answer for this account a moment ago",
					);
				pausedUntil.delete(tenantId);
				let decision: PlanAdmissionDecision | undefined;
				try {
					decision = await decide(asked);
				} catch (error) {
					if (!(error instanceof CiPlanRejectedError))
						pausedUntil.set(tenantId, nowMs() + CI_PLAN_PAUSE_MS);
					throw error;
				}
				if (!decision) throw new CiPlanSpentError();
				return decision;
			},
			async release({ tenantId, admissionKey }) {
				const answer = checkCiPlanReleased(
					await ask("release", { tenantId, admissionKey }),
				);
				if (!answer.ok) throw unusable("release");
				return answer.value.released;
			},
		},
		async settle(settlement) {
			if (!checkCiPlanSettled(await ask("settle", settlement)).ok)
				throw unusable("settle");
		},
	};
}
