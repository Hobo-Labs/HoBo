import { create } from "@bufbuild/protobuf";
import {
	CampConditionType,
	CampStatusRecordSchema,
	ComplianceRecordSchema,
	ComplianceState,
	ConditionStatus,
	PromotionRecordSchema,
	PromotionState,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetRecordSchema,
	SignalSource,
} from "@hobo/cd-core";
import { observedDrift } from "@hobo/cd-core/reconcile";
import {
	PROMOTIONS_MAX_LIMIT,
	parseReadRequest,
	RELEASE_ACTION_REASONS,
	recordJson,
	SERVICE_FAILURES,
	type ServiceFailureCode,
	serviceRefusal,
	statusOf,
} from "@hobo/cd-core/service";
import type { JsonObject, JsonValue } from "@hobo/core";
import { describe, expect, it, vi } from "vitest";
import {
	type ReleaseCommand,
	type ReleaseOperatorOptions,
	releaseOperator,
} from "../src/index.js";

const app = "shop";
const releaseId =
	"sha256:6d820a3a0fc4a9594d347a627465c867e8eb4cc2a5c5b7529852fc1d5dc45357";
const planId =
	"sha256:ca0aab4580b5b4783988099e49c8ad4cac01c70966056ae77bb500da4d7909d4";
const operationId =
	"sha256:5932f7005109b73d9fb77cccbc22b8f2380674fd75436a82afa82b183d87d9e3";
const item = { app, releaseId, version: "3.1.0" };
const release = {
	v: 1,
	...item,
	identity: { members: [{ key: "web", type: "static" }] },
	assurance: "identical-bytes",
};
const plan = {
	v: 1,
	...item,
	planId,
	generation: 0,
	desired: [
		{
			stepId: "publish",
			unit: "assignments",
			percent: 100,
			dependencyIds: ["approve"],
		},
	],
};
const op = {
	v: 1,
	...item,
	planId,
	operationId,
	state: "accepted",
	stateVersion: 2,
	observed: { currentVersion: "3.1.0", previousVersion: "3.0.0" },
};
const planDigest = `sha256:${"a".repeat(64)}`;
const subjectId = `sha256:${"b".repeat(64)}`;
const targetId = `sha256:${"c".repeat(64)}`;
const evidenceDigest = `sha256:${"d".repeat(64)}`;
const common = {
	v: 1,
	app,
	subjectId,
	expectedVersion: 3,
	reason: "Review release 1",
} as const;
const execute = {
	...common,
	verb: "execute",
	idempotencyKey: "for-execute",
	params: { planDigest },
} as const;
const inspection = {
	v: 1,
	app,
	verb: "inspect-source",
	subjectId: "registry",
	params: { subscription: "stable" },
} as const;
const operationIds = {
	adopt:
		"sha256:0ff760e672e0eb6abd803cf260d215ef3cb4ccfe5e6bdd8e97e685bb6adb3d64",
	propose:
		"sha256:46d711600e764274dab55be174bb36ef38bec87811d7cc98b07e86e5a640d2dc",
	approve:
		"sha256:f0fdf25967c3a592a15085e04be3901ded161c4307ef52c99a9865de011b6537",
	reject:
		"sha256:116f3c4b5c1bd799b80c234c618ad78a25ce216f65ac50097cb5e18d0a746b4d",
	execute:
		"sha256:127ca391208c793b2ed4ac5a909cd2ef973e0da405146c4870b0a4cf1adc0f97",
	pause:
		"sha256:3bc89f8046a485c03f24035e8a3d62235d517ee42975238c95b3bb7580222d08",
	resume:
		"sha256:c4f24009791ea763fb3cad57c8af58e6c59d02d82d54a8e53740ffa3958ea6dd",
	retry:
		"sha256:ded75ed36ec35648237067cfc9c4091301dd2a159834e535a66ea2b27235eaab",
	recover:
		"sha256:34681cbf4e26fb7d1285d6a159c2e40e06fdafcc667da3cfa0e4397def00d712",
	"resolve-uncertain":
		"sha256:a0ce2f7291bc1700fc4f2e09efd74023a31bb8536b35e7a9c3bc8425e4e69304",
} as const;
const verbs = [
	"approve",
	"reject",
	"execute",
	"pause",
	"resume",
	"retry",
	"recover",
] as const;
const actions: ReleaseCommand[] = [
	inspection,
	{
		...common,
		verb: "adopt",
		subjectId: "registry",
		idempotencyKey: "for-adopt",
		params: { candidateId: subjectId },
	},
	{
		...common,
		verb: "propose",
		idempotencyKey: "for-propose",
		params: { targetId },
	},
	...verbs.map((verb) => ({
		...common,
		verb,
		idempotencyKey: `for-${verb}`,
		params: { planDigest },
	})),
	{
		...common,
		verb: "resolve-uncertain",
		idempotencyKey: "for-resolve-uncertain",
		params: { planDigest, evidenceDigest, outcome: "accepted" },
	},
];

function fixture(
	transport: ReleaseOperatorOptions["transport"],
	override: Partial<ReleaseOperatorOptions> = {},
) {
	return releaseOperator({
		app,
		signal: new AbortController().signal,
		deadlineMs: Date.now() + 5000,
		transport,
		...override,
	});
}
function decision(reason: keyof typeof RELEASE_ACTION_REASONS) {
	const kind =
		reason === "ACCEPTED"
			? "accepted"
			: reason === "INSPECTED"
				? "inspected"
				: reason === "UNKNOWN_OUTCOME"
					? "uncertain"
					: "denied";
	return {
		v: 1,
		decision: kind,
		observedAt: 1234,
		reason,
		remediation: RELEASE_ACTION_REASONS[reason][1],
		evidenceRefs: [evidenceDigest],
	};
}

describe("scoped release client", () => {
	it.each(actions)(
		"sends the $verb contract and preserves the receipt",
		async (request) => {
			const body = {
				...decision(
					request.verb === "inspect-source" ? "INSPECTED" : "ACCEPTED",
				),
				app,
				subjectId: request.subjectId,
				...(request.verb === "inspect-source"
					? undefined
					: { operationId: operationIds[request.verb] }),
			};
			const transport = vi.fn(async () =>
				Response.json(body, {
					status: request.verb === "inspect-source" ? 200 : 202,
				}),
			);
			const result = await fixture(transport).action(request);
			expect(result).toMatchObject({
				ok: true,
				decision: body.decision,
				response: body,
				request,
			});
			expect(transport).toHaveBeenCalledExactlyOnceWith(
				`/v1/cd/actions/${request.verb}`,
				expect.objectContaining({
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(request),
					redirect: "error",
					signal: expect.any(AbortSignal),
				}),
			);
		},
	);
	it("follows a scoped cursor, retries a throttled read once and reads the pinned release, plan and operation", async () => {
		const nextCursor = `42.${releaseId}.xyz`;
		const responses = [
			Response.json({}, { status: 429, headers: { "retry-after": "0" } }),
			...[
				{ v: 1, items: [item], nextCursor },
				{ v: 1, items: [] },
				release,
				plan,
				op,
			].map((value) => Response.json({ ok: true, value })),
		];
		const paths: string[] = [];
		const client = fixture(async (path, init) => {
			expect(init.method).toBe("GET");
			paths.push(path);
			const next = responses.shift();
			if (!next) throw new Error("Unexpected read");
			return next;
		});
		const page = await client.list({ limit: 1 });
		expect(page).toMatchObject({
			ok: true,
			value: { v: 1, items: [item], nextCursor },
		});
		if (!page.ok) throw new Error("No first page");
		expect(
			await client.list({ limit: 1, cursor: page.value.nextCursor }),
		).toMatchObject({ ok: true, value: { items: [] } });
		expect(await client.release(releaseId)).toMatchObject({
			ok: true,
			value: release,
		});
		expect(await client.plan(planId)).toMatchObject({ ok: true, value: plan });
		expect(await client.operation(operationId)).toMatchObject({
			ok: true,
			value: op,
		});
		const first = "/v1/cd/releases?app=shop&limit=1";
		expect(paths).toEqual([
			first,
			first,
			`${first}&cursor=${encodeURIComponent(nextCursor)}`,
			`/v1/cd/releases/${releaseId}`,
			`/v1/cd/plans/${planId}`,
			`/v1/cd/operations/${operationId}`,
		]);
	});
	it.each([
		"CONFLICT",
		"STALE_PLAN",
		"UNTRUSTED_PUBLISHER",
		"UNKNOWN_OUTCOME",
		"THROTTLED",
	] as const)(
		"preserves %s and the original request without replay",
		async (reason) => {
			const body = {
				...decision(reason),
				...(reason === "UNKNOWN_OUTCOME"
					? { operationId, app, subjectId }
					: undefined),
			};
			const status = RELEASE_ACTION_REASONS[reason][0];
			const transport = vi.fn(async () =>
				Response.json(body, { status, headers: { "retry-after": "44" } }),
			);
			expect(await fixture(transport).action(execute)).toMatchObject({
				ok: false,
				reason,
				status,
				retryAfterMs: 44000,
				request: execute,
				response: body,
			});
			expect(transport).toHaveBeenCalledTimes(1);
		},
	);
	it("rejects actor, tenant, verb, version, and parameter overrides before transport", async () => {
		const transport = vi.fn(async () => Response.json({}));
		const client = fixture(transport);
		for (const fields of [
			{ actor: "other" },
			{ tenant: "south" },
			{ app: "foreign" },
			{ v: 2 },
			{ verb: "build" },
			{ verb: "adopt" },
			{ params: { planDigest, token: "fake" } },
			{ params: { targetId } },
		]) {
			const malformed = structuredClone(execute);
			Object.assign(malformed, fields);
			expect(await client.action(malformed)).toMatchObject({
				ok: false,
				reason: "INVALID_REQUEST",
			});
		}
		expect(await client.list({ limit: 201 })).toMatchObject({
			ok: false,
			reason: "INVALID_REQUEST",
		});
		expect(await client.operation("../other")).toMatchObject({
			ok: false,
			reason: "INVALID_REQUEST",
		});
		expect(transport).not.toHaveBeenCalled();
	});
	it("refuses malformed, mismatched and overprivileged responses", async () => {
		for (const patch of [
			{ v: 2 },
			{ operationId: "wrong" },
			{ actor: "user" },
			{ app: "other" },
			{ subjectId: planId },
			{ remediation: "untrusted" },
			{ decision: "denied" },
		]) {
			const response = {
				...decision("ACCEPTED"),
				app,
				subjectId,
				operationId,
				...patch,
			};
			expect(
				await fixture(async () =>
					Response.json(response, { status: 202 }),
				).action(execute),
			).toMatchObject({
				ok: false,
				decision: "uncertain",
				cause: "INVALID_RESPONSE",
			});
		}
		for (const patch of [
			{ v: 2 },
			{ releaseId: planId },
			{ actor: "other" },
			{ app: "other" },
			{ identity: {} },
			{ assurance: "arbitrary" },
			{ bindings: [{}] },
		]) {
			const client = fixture(async () =>
				Response.json({ ok: true, value: { ...release, ...patch } }),
			);
			expect(await client.release(releaseId)).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
		}
	});
	it("reads redacted Yard events and refuses foreign, malformed or private evidence", async () => {
		const row = {
			at: "2026-10-07T17:29:00Z",
			releaseId,
			planId,
			stepId: "publish",
			targetId,
			memberKey: "web",
			station: "team",
			junction: "express",
			camp: "east/shop",
			yard: "east",
			buildId: evidenceDigest,
			position: "10",
			type: "data.held",
			authority: "source",
		};
		const read = <T>(trails: T[]) =>
			fixture(async () =>
				Response.json({ ok: true, value: { ...plan, trails } }),
			).plan(planId);
		expect(await read([row])).toMatchObject({
			ok: true,
			value: { trails: [row] },
		});
		expect(await read([row, row])).toMatchObject({
			ok: false,
			reason: "INVALID_RESPONSE",
		});
		for (const patch of [
			{ releaseId: targetId },
			{ planId: targetId },
			{ type: "other" },
			{ yard: "https://secret.example" },
			{ provider: "ghp_" + "a".repeat(36) },
			{ privateMessage: "do not leak" },
			{ generation: -1 },
		]) {
			expect(await read([{ ...row, ...patch }])).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
		}
	});
	it("accepts scoped rollout progress and rejects unknown status, missing evidence links and private fields", async () => {
		const assignment = {
			...plan.desired[0],
			targetId,
			operationId,
			rolloutStatus: "READY",
		};
		type Probe = {
			targetId: string | undefined;
			operationId: string | undefined;
			rolloutStatus: string;
		};
		const read = (step: Probe) =>
			fixture(async () =>
				Response.json({ ok: true, value: { ...plan, desired: [step] } }),
			).plan(planId);
		expect(await read(assignment)).toMatchObject({
			ok: true,
			value: { desired: [assignment] },
		});
		expect(
			await read({
				...assignment,
				operationId: undefined,
				rolloutStatus: "POLICY",
			}),
		).toMatchObject({ ok: true });
		for (const patch of [
			{ rolloutStatus: "private-code" },
			{ operationId: "other" },
			{ operationId: undefined },
			{ targetId: undefined },
			{ credentials: "private" },
		]) {
			expect(await read({ ...assignment, ...patch })).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
		}
	});
	it("accepts the stable revision and a linked breach, and rejects a breach on a step that did not fail", async () => {
		const healthy = {
			releaseId,
			planId,
			version: "3.0.0",
			revision: planDigest,
		};
		const failed = {
			...plan.desired[0],
			targetId,
			operationId,
			rolloutStatus: "HEALTH_BREACH",
			stable: healthy,
			breach: {
				reason: "HEALTH_BREACH",
				previous: { ...healthy, restoredBy: planDigest },
			},
		};
		const read = <T>(step: T) =>
			fixture(async () =>
				Response.json({
					ok: true,
					value: { ...plan, desired: [step], reasons: ["HEALTH_BREACH"] },
				}),
			).plan(planId);
		expect(await read(failed)).toMatchObject({
			ok: true,
			value: { desired: [failed], reasons: ["HEALTH_BREACH"] },
		});
		for (const patch of [
			{ rolloutStatus: "READY" },
			{ stable: { ...healthy, account: "private" } },
			{ breach: { previous: healthy } },
		])
			expect(await read({ ...failed, ...patch })).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
	});
	it("accepts the Set to keep only on a step that ended with an unknown outcome", async () => {
		const read = <T>(step: T) =>
			fixture(async () =>
				Response.json({
					ok: true,
					value: { ...plan, desired: [step], reasons: ["UNKNOWN_OUTCOME"] },
				}),
			).plan(planId);
		const stopped = {
			...plan.desired[0],
			targetId,
			operationId,
			campId: "production",
			rolloutStatus: "UNKNOWN_OUTCOME",
			currentSetId: "set_0123456789abcdef",
		};
		expect(await read(stopped)).toMatchObject({
			ok: true,
			value: { desired: [stopped] },
		});
		for (const patch of [
			{ rolloutStatus: "READY" },
			{ campId: undefined },
			{ operationId: undefined },
			{ currentSetId: 7 },
		])
			expect(await read({ ...stopped, ...patch })).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
	});
	it("accepts a closed window only on an unfinished step", async () => {
		const read = <T>(step: T) =>
			fixture(async () =>
				Response.json({
					ok: true,
					value: { ...plan, desired: [step], reasons: ["OUTSIDE_WINDOW"] },
				}),
			).plan(planId);
		const held = {
			...plan.desired[0],
			targetId,
			operationId,
			rolloutStatus: "POLICY",
			hold: "OUTSIDE_WINDOW",
		};
		expect(await read(held)).toMatchObject({
			ok: true,
			value: { desired: [held] },
		});
		for (const patch of [{ rolloutStatus: "READY" }, { hold: "private-code" }])
			expect(await read({ ...held, ...patch })).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
	});
	it("retains required trust distinctions and unknown operation state", async () => {
		const transport = async () =>
			Response.json({
				ok: true,
				value: { ...release, assurance: "provider-revision" },
			});
		expect(
			await fixture(transport, { minimumAssurance: "identical-bytes" }).release(
				releaseId,
			),
		).toMatchObject({ ok: false, reason: "INSUFFICIENT_EVIDENCE" });
		expect(await fixture(transport).release(releaseId)).toMatchObject({
			ok: true,
			value: { assurance: "provider-revision" },
		});
		const value = {
			...op,
			state: "uncertain",
			reasons: ["UNKNOWN_OUTCOME"],
			nextActions: ["resolve-uncertain"],
		};
		expect(
			await fixture(async () => Response.json({ ok: true, value })).operation(
				operationId,
			),
		).toMatchObject({ ok: true, value });
	});
	it("preserves trusted read remediation and does not expose transport details", async () => {
		const code = "not-found";
		const remediation = SERVICE_FAILURES[code].remediation;
		const response = Response.json(
			{
				ok: false,
				reasons: [{ code, message: "invisible", remediation, subject: "id" }],
			},
			{ status: 404, headers: { "x-session": "do-not-return" } },
		);
		expect(await fixture(async () => response).release(releaseId)).toEqual({
			ok: false,
			status: 404,
			reason: code,
			remediation,
		});
		const broken = fixture(async () => {
			throw new Error("do-not-return");
		});
		expect(await broken.list()).toEqual({
			ok: false,
			status: 0,
			reason: "TRANSPORT_ERROR",
		});
	});
	it("aborts even when an injected reader ignores cancellation", async () => {
		const controller = new AbortController();
		const client = fixture(async () => new Promise<Response>(() => {}), {
			signal: controller.signal,
		});
		const result = client.list();
		controller.abort();
		expect(await result).toMatchObject({ ok: false, reason: "ABORTED" });
	});
	it("retains the immutable replay key and plan after an ambiguous timeout", async () => {
		vi.useFakeTimers();
		try {
			const transport = vi.fn(async () => new Promise<Response>(() => {}));
			const original = structuredClone(execute);
			const pending = fixture(transport).action(original);
			Object.assign(original, {
				expectedVersion: 99,
				idempotencyKey: "other",
				params: { planDigest: releaseId },
			});
			await vi.advanceTimersByTimeAsync(5000);
			const timeout = await pending;
			expect(timeout).toMatchObject({
				ok: false,
				reason: "UNKNOWN_OUTCOME",
				cause: "DEADLINE_EXCEEDED",
				request: execute,
			});
			expect(transport).toHaveBeenCalledTimes(1);
			if (!("request" in timeout)) throw new Error("No replay state");
			expect(Object.isFrozen(timeout.request.params)).toBe(true);
			const replay = vi.fn(async () =>
				Response.json(
					{ ...decision("ACCEPTED"), app, subjectId, operationId },
					{ status: 202 },
				),
			);
			expect(await fixture(replay).action(timeout.request)).toMatchObject({
				ok: true,
				response: { operationId },
			});
			expect(replay).toHaveBeenCalledExactlyOnceWith(
				"/v1/cd/actions/execute",
				expect.objectContaining({ body: JSON.stringify(execute) }),
			);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("release client limits", () => {
	const read = (
		transport: ReleaseOperatorOptions["transport"],
		override: Partial<ReleaseOperatorOptions> = {},
	) => fixture(transport, override).release(releaseId);
	const throttled = (retryAfter?: string) => () =>
		new Response("{}", {
			status: 429,
			headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
		});
	const json = { "content-type": "application/json" };

	it.each<[string, string, number, () => Response]>([
		["a second refusal", "THROTTLED", 2, throttled("0")],
		["no retry time", "THROTTLED", 1, throttled()],
		["an unreadable retry time", "THROTTLED", 1, throttled("soon")],
		["a retry after the deadline", "THROTTLED", 1, throttled("3600")],
		[
			"a retry date after the deadline",
			"THROTTLED",
			1,
			throttled(new Date(Date.now() + 3_600_000).toUTCString()),
		],
		["another media type", "INVALID_RESPONSE", 1, () => new Response("{}")],
		[
			"no media type",
			"INVALID_RESPONSE",
			1,
			() => new Response(new Uint8Array(2)),
		],
		[
			"no body",
			"INVALID_RESPONSE",
			1,
			() => new Response(null, { headers: json }),
		],
		[
			"an oversized body",
			"INVALID_RESPONSE",
			1,
			() => new Response(" ".repeat(4 * 1024 * 1024 + 1), { headers: json }),
		],
		[
			"a body that is not JSON",
			"INVALID_RESPONSE",
			1,
			() => new Response("{", { headers: json }),
		],
		[
			"a service code with another status",
			"INVALID_RESPONSE",
			1,
			() =>
				Response.json(
					{
						ok: false,
						reasons: [
							{
								code: "not-found",
								message: "",
								remediation: SERVICE_FAILURES["not-found"].remediation,
								subject: "id",
							},
						],
					},
					{ status: 500 },
				),
		],
		[
			"an unknown service code",
			"INVALID_RESPONSE",
			1,
			() =>
				Response.json(
					{ ok: false, reasons: [{ code: "toString" }] },
					{ status: 404 },
				),
		],
		[
			"an unshaped refusal",
			"INVALID_RESPONSE",
			1,
			() => Response.json({ ok: false }, { status: 404 }),
		],
	])("answers %s with %s", async (_case, reason, sends, answer) => {
		const transport = vi.fn(async () => answer());
		expect(await read(transport)).toMatchObject({ ok: false, reason });
		expect(transport).toHaveBeenCalledTimes(sends);
	});

	it("waits as long as the server asks before the one retry", async () => {
		vi.useFakeTimers();
		try {
			const answers = [
				throttled("2")(),
				Response.json({ ok: true, value: release }),
			];
			const transport = vi.fn(async () => {
				const next = answers.shift();
				if (!next) throw new Error("Unexpected read");
				return next;
			});
			const pending = read(transport);
			await vi.advanceTimersByTimeAsync(1999);
			expect(transport).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(await pending).toMatchObject({ ok: true, value: release });
		} finally {
			vi.useRealTimers();
		}
	});

	it.each<[string, () => Partial<ReleaseOperatorOptions>]>([
		["ABORTED", () => ({ signal: AbortSignal.abort() })],
		["DEADLINE_EXCEEDED", () => ({ deadlineMs: Date.now() })],
		["INVALID_REQUEST", () => ({ deadlineMs: Number.MAX_SAFE_INTEGER })],
	])("sends nothing once the answer is %s", async (reason, override) => {
		const transport = vi.fn(async () => Response.json({}));
		const failure = { ok: false, status: 0, reason };
		expect(await read(transport, override())).toEqual(failure);
		for (const request of [execute, inspection])
			expect(await fixture(transport, override()).action(request)).toEqual(
				failure,
			);
		expect(transport).not.toHaveBeenCalled();
	});

	it("refuses ids that are not digests, and an invalid scope", async () => {
		const transport = vi.fn(async () => Response.json({}));
		const client = fixture(transport);
		for (const get of [client.release, client.plan, client.operation])
			expect(await get("../other")).toMatchObject({
				ok: false,
				reason: "INVALID_REQUEST",
			});
		expect(transport).not.toHaveBeenCalled();
		expect(() => fixture(transport, { app: "../shop" })).toThrow(TypeError);
	});

	it("reports a failed inspection as it is, because it changed nothing", async () => {
		const refused = async (request: ReleaseCommand) =>
			fixture(async () => {
				throw new Error("connection reset");
			}).action(request);
		expect(await refused(inspection)).toEqual({
			ok: false,
			status: 0,
			reason: "TRANSPORT_ERROR",
		});
		expect(await refused(execute)).toMatchObject({
			decision: "uncertain",
			cause: "TRANSPORT_ERROR",
		});
	});
});

describe("release evidence", () => {
	const at = "2026-10-07T17:29:00Z";
	const binding = {
		key: "web",
		buildId: evidenceDigest,
		evidenceRefs: [evidenceDigest],
	};
	const exposure = { unit: "users", numerator: 5, denominator: 100 };
	const event = { type: "cd.Planned", position: "3", at, releaseId, planId };
	const installation = {
		...exposure,
		metric: "installs",
		source: "store",
		observedAt: at,
	};
	const observed = { targetId, currentVersion: "3.1.0", exposure };
	const full = {
		...release,
		bindings: [binding, { ...binding, buildId: "" }],
		legacy: [planId],
		timeline: [event],
		installations: [installation],
		observed,
	};
	const read = <T>(value: T) =>
		fixture(async () => Response.json({ ok: true, value })).release(releaseId);

	it("keeps the builds, timeline, installations and exposure the service recorded", async () => {
		expect(await read(full)).toMatchObject({ ok: true, value: full });
	});

	it.each([
		[
			"a build that is not a digest",
			{ bindings: [{ ...binding, buildId: "1" }] },
		],
		["a legacy id that is not a digest", { legacy: ["3.0.0"] }],
		[
			"an event of another release",
			{ timeline: [{ ...event, releaseId: planId }] },
		],
		["an event without a time", { timeline: [{ ...event, at: "soon" }] }],
		[
			"more installations than devices",
			{ installations: [{ ...installation, numerator: 101 }] },
		],
		[
			"exposure of nobody",
			{
				observed: {
					...observed,
					exposure: { ...exposure, numerator: 0, denominator: 0 },
				},
			},
		],
		[
			"a source that is a URL",
			{
				installations: [{ ...installation, source: "https://store.example" }],
			},
		],
		["an identity that is not a record", { identity: "shop" }],
		["an identity without members", { identity: { members: [] } }],
		["an identity of another shape", { identity: { app, version: "3.1.0" } }],
	])("refuses %s", async (_case, change) => {
		expect(await read({ ...full, ...change })).toMatchObject({
			ok: false,
			reason: "INVALID_RESPONSE",
		});
	});
});

describe("Camp governance", () => {
	const campId = "production";
	const at = "2026-12-20T10:00:00Z";
	const later = "2026-12-21T10:00:00Z";
	const railDigest = evidenceDigest;
	const condition = (
		type: CampConditionType,
		status = ConditionStatus.TRUE,
	) => ({ type, status, source: SignalSource.STATION, since: at });
	const inventory = (
		conditions = [condition(CampConditionType.REACHABLE)],
		camp = campId,
	) =>
		recordJson(
			CampStatusRecordSchema,
			create(CampStatusRecordSchema, {
				campId: camp,
				conditions,
				updatedAt: at,
			}),
		);
	const observation = create(ReconcileObservationRecordSchema, {
		campId,
		setId: "set-1",
		fenceToken: "7",
		observedAt: at,
		status: ReconcileStatus.CONVERGING,
		resources: [
			{ resource: "api", driftKind: "modified:image", kind: "container" },
			{ resource: "web", healthy: true, kind: "web" },
		],
	});
	const observationJson = recordJson(
		ReconcileObservationRecordSchema,
		observation,
	);
	const evaluation = (
		state: ComplianceState,
		evaluatedAt: string,
		candidate = false,
	) =>
		recordJson(
			ComplianceRecordSchema,
			create(ComplianceRecordSchema, {
				campId,
				railDigest,
				candidate,
				state,
				observationPosition: "12",
				evaluatedAt,
				findings: [
					{
						rule: "baseline/encryption",
						resource: "bucket",
						state,
						severity: "high",
						controls: ["SC-28"],
					},
				],
			}),
		);
	const promotion = (
		promotionId: string,
		state: PromotionState,
		targetCampIds = [campId],
	) =>
		recordJson(
			PromotionRecordSchema,
			create(PromotionRecordSchema, {
				promotionId,
				targetCampIds,
				state,
				requestedAt: at,
			}),
		);
	const status: JsonObject = {
		campId,
		current: recordJson(
			SetRecordSchema,
			create(SetRecordSchema, { campId, setId: "set-1" }),
		),
		drift: JSON.parse(JSON.stringify(observedDrift(observation))),
		observation: observationJson,
		inventory: inventory(),
	};
	const { observation: _observation, ...unobserved } = {
		...status,
		drift: { resources: [], proposedDiff: [] },
	};
	const { inventory: _inventory, ...withoutInventory } = status;
	const answers = {
		campStatus: status,
		compliance: {
			compliance: [
				evaluation(ComplianceState.COMPLIANT, at),
				evaluation(ComplianceState.NONCOMPLIANT, later),
				evaluation(ComplianceState.COMPLIANT, later, true),
			],
		},
		promotions: {
			promotions: [
				promotion("prm-2", PromotionState.AWAITING_APPROVAL),
				promotion("prm-1", PromotionState.PROMOTED),
			],
		},
	};
	type Answers = Record<keyof typeof answers, JsonObject>;
	const refuse = (refusal: ReturnType<typeof serviceRefusal>) =>
		Response.json(
			{
				ok: false,
				reasons: refusal.reasons.map(
					({ code, message, remediation, subject }) => ({
						code,
						message,
						remediation,
						subject,
					}),
				),
			},
			{ status: statusOf(refusal) },
		);
	const service = (
		change: Partial<Answers> = {},
		refused: Partial<Record<keyof Answers, ServiceFailureCode>> = {},
	) =>
		vi.fn(async (path: string, init: RequestInit) => {
			const parsed = parseReadRequest({
				method: init.method ?? "GET",
				path,
				headers: {},
			});
			if (!parsed.ok) return refuse(parsed);
			if (parsed.value.kind !== "read") throw new Error("Unexpected route");
			const { kind } = parsed.value.route;
			if (
				kind !== "campStatus" &&
				kind !== "compliance" &&
				kind !== "promotions"
			)
				throw new Error("Unexpected route");
			const code = refused[kind];
			return code
				? refuse(serviceRefusal(code, "refused", kind))
				: Response.json({ ok: true, value: { ...answers, ...change }[kind] });
		});
	const read = (change?: Partial<Answers>) =>
		fixture(service(change)).governance(campId);

	it("reads drift, health, enforced compliance and pending approvals, and reports budget as unsupported", async () => {
		const transport = service();
		const reachable = {
			type: "reachable",
			status: "true",
			source: "station",
			reason: "",
			since: at,
		};
		expect(
			await fixture(transport, {
				minimumAssurance: "identical-bytes",
			}).governance(campId),
		).toEqual({
			ok: true,
			status: 200,
			value: {
				campId,
				drift: {
					state: "observed",
					observedAt: at,
					resources: [
						{
							resource: "api",
							driftClass: "modified",
							fields: ["image"],
							kind: "container",
							classification: "",
							outputsHash: "",
						},
					],
				},
				health: { state: "healthy", conditions: [reachable], failing: [] },
				compliance: {
					state: "noncompliant",
					evaluatedAt: later,
					findings: [
						{
							rule: "baseline/encryption",
							resource: "bucket",
							state: "noncompliant",
							severity: "high",
							controls: ["SC-28"],
							observed: "",
							ownershipConflict: false,
						},
					],
				},
				pendingApprovals: {
					complete: true,
					promotions: [
						{ promotionId: "prm-2", requestedAt: at, targetCampIds: [campId] },
					],
				},
				budget: { state: "unsupported" },
			},
		});
		expect(transport.mock.calls.map(([path]) => path)).toEqual([
			"/v1/cd/camps/production/status",
			"/v1/cd/compliance?camp=production",
			`/v1/cd/promotions?camp=production&limit=${PROMOTIONS_MAX_LIMIT}`,
		]);
	});

	it("tells a Camp nobody observed or evaluated from a converged and compliant one", async () => {
		expect(
			await read({
				campStatus: { ...unobserved, inventory: inventory([]) },
				compliance: {
					compliance: [evaluation(ComplianceState.COMPLIANT, at, true)],
				},
				promotions: { promotions: [] },
			}),
		).toMatchObject({
			ok: true,
			value: {
				drift: { state: "unobserved" },
				health: { state: "unknown", failing: [] },
				compliance: { state: "unevaluated" },
				pendingApprovals: { complete: true, promotions: [] },
				budget: { state: "unsupported" },
			},
		});
	});

	it.each([
		ReconcileStatus.UNSPECIFIED,
		ReconcileStatus.CONVERGING,
		ReconcileStatus.BLOCKED,
	])(
		"does not call a pass that inspected nothing (status %i) free of drift",
		async (passStatus) => {
			const pass = create(ReconcileObservationRecordSchema, {
				campId,
				status: passStatus,
				observedAt: at,
			});
			expect(
				await read({
					campStatus: {
						...unobserved,
						observation: recordJson(ReconcileObservationRecordSchema, pass),
					},
				}),
			).toMatchObject({ value: { drift: { state: "unobserved" } } });
		},
	);

	it("says when a pending approval may be missing", async () => {
		const complete = async (...promotions: JsonValue[]) => {
			const result = await read({ promotions: { promotions } });
			return result.ok && result.value.pendingApprovals.complete;
		};
		const both = ["eu", campId];
		const { AWAITING_WINDOW, PROMOTED } = PromotionState;
		expect(await complete(promotion("a", AWAITING_WINDOW))).toBe(true);
		expect(await complete(promotion("a", PROMOTED, both))).toBe(true);
		expect(await complete(promotion("a", AWAITING_WINDOW, both))).toBe(false);
		expect(
			await complete(
				...Array(PROMOTIONS_MAX_LIMIT).fill(promotion("a", PROMOTED)),
			),
		).toBe(false);
	});

	it("names each failing condition and leaves posture to compliance", async () => {
		const health = async (...failing: CampConditionType[]) => {
			const result = await read({
				campStatus: {
					...status,
					inventory: inventory([
						condition(CampConditionType.REACHABLE),
						...failing.map((type) => condition(type, ConditionStatus.FALSE)),
					]),
				},
			});
			return result.ok && result.value.health;
		};
		expect(await health(CampConditionType.POSTURE_COMPLIANT)).toMatchObject({
			state: "healthy",
			failing: [],
		});
		expect(
			await health(
				CampConditionType.POSTURE_COMPLIANT,
				CampConditionType.LEASED,
			),
		).toMatchObject({
			state: "unhealthy",
			failing: [{ type: "leased", status: "false", source: "station" }],
		});
	});

	it("encodes the slash of a Camp id and keeps the refusal of the CD read API", async () => {
		const transport = service();
		expect(await fixture(transport).governance("yard/camp")).toEqual({
			ok: false,
			status: 400,
			reason: "query-invalid",
			remediation: SERVICE_FAILURES["query-invalid"].remediation,
		});
		expect(transport.mock.calls.map(([path]) => path)).toEqual([
			"/v1/cd/camps/yard%2Fcamp/status",
			"/v1/cd/compliance?camp=yard%2Fcamp",
			`/v1/cd/promotions?camp=yard%2Fcamp&limit=${PROMOTIONS_MAX_LIMIT}`,
		]);
	});

	it.each(["", "../other", "a%2Fb", "a b"])(
		"sends nothing for the Camp id %j",
		async (id) => {
			const transport = service();
			expect(await fixture(transport).governance(id)).toMatchObject({
				ok: false,
				reason: "INVALID_REQUEST",
			});
			expect(transport).not.toHaveBeenCalled();
		},
	);

	it.each([
		["campStatus", "not-found"],
		["compliance", "store-unavailable"],
		["promotions", "view-failed"],
	] as const)("fails the whole read when %s answers %s", async (kind, code) => {
		expect(
			await fixture(service({}, { [kind]: code })).governance(campId),
		).toEqual({
			ok: false,
			status: SERVICE_FAILURES[code].status,
			reason: code,
			remediation: SERVICE_FAILURES[code].remediation,
		});
	});

	it.each<[string, Partial<Answers>]>([
		["a Camp without inventory", { campStatus: withoutInventory }],
	])("refuses %s", async (_case, change) => {
		expect(await read(change)).toEqual({
			ok: false,
			status: 200,
			reason: "INSUFFICIENT_EVIDENCE",
		});
	});

	it.each<[string, Partial<Answers>]>([
		["the status of another Camp", { campStatus: { ...status, campId: "b" } }],
		[
			"the inventory of another Camp",
			{ campStatus: { ...status, inventory: inventory([], "b") } },
		],
		[
			"a status without drift",
			{ campStatus: { campId, inventory: inventory() } },
		],
		[
			"an unknown drift class",
			{
				campStatus: {
					...status,
					drift: {
						resources: [
							{
								resource: "api",
								driftClass: "moved",
								fields: [],
								kind: "",
								classification: "",
								outputsHash: "",
							},
						],
						proposedDiff: [],
					},
				},
			},
		],
		[
			"drift nobody observed",
			{ campStatus: { ...unobserved, drift: status.drift ?? {} } },
		],
		[
			"a drift summary that omits an observed change",
			{ campStatus: { ...unobserved, observation: observationJson } },
		],
		[
			"an unknown reconciliation status",
			{
				campStatus: {
					...unobserved,
					observation: { campId, observedAt: at, status: 999 },
				},
			},
		],
		[
			"a condition without a status",
			{
				campStatus: {
					...status,
					inventory: inventory([
						condition(CampConditionType.LEASED, ConditionStatus.UNSPECIFIED),
					]),
				},
			},
		],
		["a private field", { campStatus: { ...status, token: "private" } }],
		["no compliance list", { compliance: {} }],
		[
			"a compliance record without a state",
			{
				compliance: {
					compliance: [evaluation(ComplianceState.UNSPECIFIED, at)],
				},
			},
		],
		[
			"an approval targeting only another Camp",
			{
				promotions: {
					promotions: [
						promotion("prm-1", PromotionState.AWAITING_APPROVAL, ["eu"]),
					],
				},
			},
		],
		[
			"more promotions than requested",
			{
				promotions: {
					promotions: Array(PROMOTIONS_MAX_LIMIT + 1).fill(
						promotion("prm-1", PromotionState.PROMOTED),
					),
				},
			},
		],
		[
			"a promotion without a request time",
			{
				promotions: {
					promotions: [
						{
							promotionId: "prm-1",
							targetCampIds: [campId],
							state: "PROMOTION_STATE_AWAITING_APPROVAL",
						},
					],
				},
			},
		],
		[
			"an unknown promotion state",
			{
				promotions: {
					promotions: [
						{ promotionId: "prm-1", state: "STALLED", requestedAt: at },
					],
				},
			},
		],
	])("refuses %s as malformed", async (_case, change) => {
		expect(await read(change)).toEqual({
			ok: false,
			status: 200,
			reason: "INVALID_RESPONSE",
		});
	});
});
