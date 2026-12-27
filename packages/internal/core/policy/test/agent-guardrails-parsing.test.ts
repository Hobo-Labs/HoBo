import { describe, expect, it } from "vitest";

import {
	ACTION_CLASS_EFFECTS,
	ACTION_CLASSES,
	AGENT_GUARDRAILS_ENGINE_ID,
	AGENT_GUARDRAILS_SCHEMA_VERSION,
	canAgentProceed,
	classifyActionClass,
	evaluateAgentGuardrail,
	parseAgentGuardrailPolicy,
	rebuildAgentGuardrailState,
} from "../src/agent-guardrails.js";
import { POLICY_IR_SCHEMA_VERSION } from "../src/policy-ir.js";
import type { JsonFixtureObject } from "./support/json-fixture.js";

const AGENT_ID = "tenant-a/agent-deploy";

function req(overrides: JsonFixtureObject = {}) {
	return {
		schemaVersion: POLICY_IR_SCHEMA_VERSION,
		subject: {
			kind: "agent",
			id: "agent:tenant-a/agent-deploy",
			delegatedBy: "user:platform-admin",
		},
		action: "hobo:deployment:apply",
		resource: { kind: "deployment", id: "d-1" },
		phase: "apply",
		context: { costEstimateUsd: 0 },
		...overrides,
	};
}

function policy(overrides: JsonFixtureObject = {}) {
	return {
		agentId: AGENT_ID,
		actionClasses: {
			read: "auto-allow",
			write: "require-approval",
			deploy: "require-approval",
			destroy: "deny",
			token: "require-approval",
			admin: "deny",
		},
		spendCapUsd: 50,
		allowedApprovers: ["user:platform-admin"],
		...overrides,
	};
}

describe("classifyActionClass", () => {
	it("is checked in precedence order, destroy first", () => {
		expect(classifyActionClass("hobo:deployment:apply-destroy")).toBe(
			"destroy",
		);
		expect(classifyActionClass("hobo:resource.delete")).toBe("destroy");
		expect(classifyActionClass("admin:token:mint")).toBe("token");
		expect(classifyActionClass("deployment:promote:admin")).toBe("deploy");
	});

	it("classifies each deployment mutation verb as deploy", () => {
		for (const verb of ["apply", "promote", "rollback"]) {
			expect(classifyActionClass(`hobo:deployment:${verb}`)).toBe("deploy");
		}
		expect(classifyActionClass("hobo:deployment:get")).toBe("read");
	});

	it("classifies each read verb", () => {
		for (const verb of ["get", "list", "read", "inspect", "tail"]) {
			expect(classifyActionClass(`hobo:camp:${verb}`)).toBe("read");
		}
	});

	it("classifies token and admin actions", () => {
		expect(classifyActionClass("hobo:token:rotate")).toBe("token");
		expect(classifyActionClass("hobo:admin:impersonate")).toBe("admin");
	});

	it("is case-insensitive", () => {
		expect(classifyActionClass("HOBO:RESOURCE.DELETE")).toBe("destroy");
		expect(classifyActionClass("Hobo:Camp:List")).toBe("read");
	});

	it("defaults unknown actions to write, not read", () => {
		expect(classifyActionClass("hobo:camp:frobnicate")).toBe("write");
		expect(classifyActionClass("")).toBe("write");
		expect(classifyActionClass(undefined)).toBe("write");
		expect(classifyActionClass(null)).toBe("write");
	});

	it("stringifies a non-string action rather than throwing", () => {
		expect(classifyActionClass(7)).toBe("write");
		expect(classifyActionClass({ toString: () => "hobo:destroy" })).toBe(
			"destroy",
		);
	});
});

describe("parseAgentGuardrailPolicy", () => {
	it("parses a full policy", () => {
		const parsed = parseAgentGuardrailPolicy(policy());
		expect(parsed.schemaVersion).toBe(AGENT_GUARDRAILS_SCHEMA_VERSION);
		expect(parsed.agentId).toBe(AGENT_ID);
		expect(parsed.spendCapUsd).toBe(50);
		expect(parsed.allowedApprovers).toEqual(["user:platform-admin"]);
		expect(parsed.destroyGrant).toEqual({ granted: false, grantId: null });
	});

	it("defaults every unlisted action class to require-approval", () => {
		const parsed = parseAgentGuardrailPolicy({ agentId: AGENT_ID });
		for (const actionClass of ACTION_CLASSES) {
			expect(parsed.actionClasses[actionClass]).toBe("require-approval");
		}
	});

	it("fills in only the classes the author omitted", () => {
		const parsed = parseAgentGuardrailPolicy({
			agentId: AGENT_ID,
			actionClasses: { read: "auto-allow" },
		});
		expect(parsed.actionClasses.read).toBe("auto-allow");
		expect(parsed.actionClasses.destroy).toBe("require-approval");
	});

	it("ignores action classes outside the vocabulary", () => {
		const parsed = parseAgentGuardrailPolicy({
			agentId: AGENT_ID,
			actionClasses: { read: "auto-allow", teleport: "auto-allow" },
		});
		expect(Object.keys(parsed.actionClasses).sort()).toEqual(
			[...ACTION_CLASSES].sort(),
		);
	});

	it("rejects an effect outside the vocabulary and names the class", () => {
		expect(() =>
			parseAgentGuardrailPolicy({
				agentId: AGENT_ID,
				actionClasses: { destroy: "allow" },
			}),
		).toThrowError(/policy\.actionClasses\.destroy/u);
		expect(ACTION_CLASS_EFFECTS).toEqual([
			"auto-allow",
			"require-approval",
			"deny",
		]);
	});

	it("rejects a non-object policy or actionClasses", () => {
		expect(() => parseAgentGuardrailPolicy(null)).toThrowError(
			/policy must be an object/u,
		);
		expect(() => parseAgentGuardrailPolicy([])).toThrowError(
			/policy must be an object/u,
		);
		expect(() =>
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, actionClasses: [] }),
		).toThrowError(/policy\.actionClasses must be an object/u);
	});

	it("requires a non-empty agentId and trims it", () => {
		expect(() => parseAgentGuardrailPolicy({})).toThrowError(
			/policy\.agentId/u,
		);
		expect(() => parseAgentGuardrailPolicy({ agentId: "   " })).toThrowError(
			/policy\.agentId/u,
		);
		expect(
			parseAgentGuardrailPolicy({ agentId: ` ${AGENT_ID} ` }).agentId,
		).toBe(AGENT_ID);
	});

	it("treats an absent or null spendCapUsd as no cap", () => {
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID }).spendCapUsd,
		).toBeNull();
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, spendCapUsd: null })
				.spendCapUsd,
		).toBeNull();
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, spendCapUsd: 0 })
				.spendCapUsd,
		).toBe(0);
	});

	it("rounds the spend cap to cents and rejects negative or non-finite caps", () => {
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, spendCapUsd: 10.005 })
				.spendCapUsd,
		).toBe(10.01);
		for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "abc"]) {
			expect(() =>
				parseAgentGuardrailPolicy({ agentId: AGENT_ID, spendCapUsd: bad }),
			).toThrowError(/policy\.spendCapUsd/u);
		}
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, spendCapUsd: "25" })
				.spendCapUsd,
		).toBe(25);
	});

	it("defaults allowedApprovers to an empty list and rejects non-string members", () => {
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID }).allowedApprovers,
		).toEqual([]);
		expect(() =>
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, allowedApprovers: [1] }),
		).toThrowError(/policy\.allowedApprovers/u);
		expect(() =>
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, allowedApprovers: "u" }),
		).toThrowError(/policy\.allowedApprovers/u);
	});

	it("copies allowedApprovers so the caller cannot mutate the parsed policy", () => {
		const approvers = ["user:a"];
		const parsed = parseAgentGuardrailPolicy({
			agentId: AGENT_ID,
			allowedApprovers: approvers,
		});
		approvers.push("user:attacker");
		expect(parsed.allowedApprovers).toEqual(["user:a"]);
	});

	it("normalizes destroyGrant, requiring a literal true to grant", () => {
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID }).destroyGrant,
		).toEqual({ granted: false, grantId: null });
		expect(
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, destroyGrant: null })
				.destroyGrant,
		).toEqual({ granted: false, grantId: null });
		expect(
			parseAgentGuardrailPolicy({
				agentId: AGENT_ID,
				destroyGrant: { granted: true, grantId: 42 },
			}).destroyGrant,
		).toEqual({ granted: true, grantId: "42" });
		expect(
			parseAgentGuardrailPolicy({
				agentId: AGENT_ID,
				destroyGrant: { granted: "true" },
			}).destroyGrant,
		).toEqual({ granted: false, grantId: null });
		expect(() =>
			parseAgentGuardrailPolicy({ agentId: AGENT_ID, destroyGrant: "yes" }),
		).toThrowError(/policy\.destroyGrant must be an object/u);
	});
});

describe("evaluateAgentGuardrail — input normalization", () => {
	it("rejects a non-object input", () => {
		expect(() => evaluateAgentGuardrail(null)).toThrowError(
			/input must be an object/u,
		);
	});

	it("defaults the enforcement point to gateway and accepts runtime", () => {
		const gateway = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(gateway.decision.evidence.enforcementPoint ?? "gateway").toBe(
			"gateway",
		);
		const runtime = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
			enforcementPoint: "runtime",
		});
		expect(runtime.events[0].audit.enforcementPoint).toBe("runtime");
		expect(
			evaluateAgentGuardrail({
				request: req({ action: "hobo:camp:list" }),
				policy: policy(),
				enforcementPoint: "sidecar",
			}).events[0].audit.enforcementPoint,
		).toBe("gateway");
	});

	it("treats an absent metering view as zero prior spend", () => {
		const result = evaluateAgentGuardrail({
			request: req({
				action: "hobo:camp:list",
				context: { costEstimateUsd: 5 },
			}),
			policy: policy({ spendCapUsd: 10 }),
		});
		expect(result.events[0].audit.currentSpendUsd).toBe(0);
		expect(result.events[0].audit.projectedSpendUsd).toBe(5);
		expect(result.decision.effect).toBe("allow");
	});

	it("reads agent spend from a scoped numeric entry or a cost object", () => {
		for (const entry of [12.5, { cost: 12.5 }]) {
			const result = evaluateAgentGuardrail({
				request: req({
					action: "hobo:camp:list",
					context: { costEstimateUsd: 1 },
				}),
				policy: policy(),
				meteringView: { seq: 3, scopeCosts: { [`agent:${AGENT_ID}`]: entry } },
			});
			expect(result.events[0].audit.currentSpendUsd).toBe(12.5);
		}
	});

	it("reads zero for an entry with no cost and for another agent's scope", () => {
		const other = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
			meteringView: { scopeCosts: { "agent:someone-else": 999 } },
		});
		expect(other.events[0].audit.currentSpendUsd).toBe(0);
		const noCost = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
			meteringView: { scopeCosts: { [`agent:${AGENT_ID}`]: {} } },
		});
		expect(noCost.events[0].audit.currentSpendUsd).toBe(0);
	});

	it("tolerates a metering view with a non-numeric seq or missing scopeCosts", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
			meteringView: { seq: "ten" },
		});
		expect(result.decision.effect).toBe("allow");
		expect(() =>
			evaluateAgentGuardrail({
				request: req({ action: "hobo:camp:list" }),
				policy: policy(),
				meteringView: "none",
			}),
		).toThrowError(/meteringView must be an object/u);
	});

	it("accepts either cost key and rounds to cents", () => {
		for (const key of ["costEstimateUsd", "estimatedCostUsd"]) {
			const result = evaluateAgentGuardrail({
				request: req({ action: "hobo:camp:list", context: { [key]: 2.345 } }),
				policy: policy(),
			});
			expect(result.events[0].audit.estimatedCostUsd).toBe(2.35);
		}
	});

	it("rounds half-cents by binary representation, not consistently half-up", () => {
		const at = (cost: number) =>
			evaluateAgentGuardrail({
				request: req({
					action: "hobo:camp:list",
					context: { costEstimateUsd: cost },
				}),
				policy: policy(),
			}).events[0].audit.estimatedCostUsd;
		expect(at(1.005)).toBe(1);
		expect(at(10.005)).toBe(10.01);
	});

	it("rejects a malformed approval", () => {
		for (const approval of [
			{ decision: "maybe", approverId: "u", approvedAt: "t" },
			{ approverId: "u", approvedAt: "t" },
		]) {
			expect(() =>
				evaluateAgentGuardrail({ request: req(), policy: policy(), approval }),
			).toThrowError(/approval\.decision/u);
		}
		expect(() =>
			evaluateAgentGuardrail({
				request: req(),
				policy: policy(),
				approval: { decision: "approved", approvedAt: "t" },
			}),
		).toThrowError(/approval\.approverId/u);
		expect(() =>
			evaluateAgentGuardrail({
				request: req(),
				policy: policy(),
				approval: { decision: "approved", approverId: "u" },
			}),
		).toThrowError(/approval\.approvedAt/u);
		expect(() =>
			evaluateAgentGuardrail({
				request: req(),
				policy: policy(),
				approval: "approved",
			}),
		).toThrowError(/approval must be an object/u);
	});

	it("treats a null approval as no approval", () => {
		const result = evaluateAgentGuardrail({
			request: req(),
			policy: policy(),
			approval: null,
		});
		expect(result.decision.effect).toBe("require-approval");
		expect(result.events[0].audit.approverId).toBeNull();
	});
});

describe("evaluateAgentGuardrail — action class gate", () => {
	it("auto-allows a class marked auto-allow and emits a cleared event", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(result.actionClass).toBe("read");
		expect(result.decision.effect).toBe("allow");
		expect(result.decision.reason).toBe("read action allowed");
		const cleared = result.events.find(
			(e) => e.type === "agent.GuardrailCleared",
		);
		expect(cleared?.data.canProceed).toBe(true);
	});

	it("denies a class marked deny and emits a blocked event", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:admin:impersonate" }),
			policy: policy(),
		});
		expect(result.actionClass).toBe("admin");
		expect(result.decision.effect).toBe("deny");
		expect(result.decision.reason).toContain("denied");
		expect(
			result.events.find((e) => e.type === "agent.GuardrailBlocked")?.data
				.canProceed,
		).toBe(false);
	});

	it("a denied class ignores an otherwise-valid approval", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:admin:impersonate" }),
			policy: policy(),
			approval: {
				decision: "approved",
				approverId: "user:platform-admin",
				approvedAt: "2026-07-01T00:00:00.000Z",
			},
		});
		expect(result.decision.effect).toBe("deny");
		expect(result.decision.approvals).toEqual([]);
	});

	it("raises an approval obligation when none is supplied", () => {
		const result = evaluateAgentGuardrail({ request: req(), policy: policy() });
		expect(result.decision.effect).toBe("require-approval");
		const obligation = result.decision.obligations[0];
		expect(obligation.kind).toBe("agent.approval.required");
		expect(obligation.id).toBe(`approval:${AGENT_ID}:hobo:deployment:apply`);
		expect(obligation.effectRef).toBe(
			`agent-guardrail:${AGENT_ID}:hobo:deployment:apply`,
		);
	});

	it("consumes an approval from an allowed approver", () => {
		const result = evaluateAgentGuardrail({
			request: req(),
			policy: policy(),
			approval: {
				decision: "approved",
				approverId: "user:platform-admin",
				approvedAt: "2026-07-01T00:00:00.000Z",
			},
		});
		expect(result.decision.effect).toBe("allow");
		expect(result.decision.approvals[0].approverId).toBe("user:platform-admin");
		expect(result.events[0].audit.approverId).toBe("user:platform-admin");
	});

	it("denies on an explicit approval denial", () => {
		const result = evaluateAgentGuardrail({
			request: req(),
			policy: policy(),
			approval: {
				decision: "denied",
				approverId: "user:platform-admin",
				approvedAt: "2026-07-01T00:00:00.000Z",
			},
		});
		expect(result.decision.effect).toBe("deny");
		expect(result.decision.reason).toBe(
			"approval denied by user:platform-admin",
		);
	});

	it("rejects an approver outside a non-empty allow-list", () => {
		const result = evaluateAgentGuardrail({
			request: req(),
			policy: policy(),
			approval: {
				decision: "approved",
				approverId: "user:intern",
				approvedAt: "2026-07-01T00:00:00.000Z",
			},
		});
		expect(result.decision.effect).toBe("deny");
		expect(result.decision.reason).toBe(
			"user:intern is not an allowed approver",
		);
	});

	it("accepts any approver when the allow-list is empty", () => {
		const result = evaluateAgentGuardrail({
			request: req(),
			policy: policy({ allowedApprovers: [] }),
			approval: {
				decision: "approved",
				approverId: "user:anyone",
				approvedAt: "2026-07-01T00:00:00.000Z",
			},
		});
		expect(result.decision.effect).toBe("allow");
	});
});

describe("evaluateAgentGuardrail — destroy protection", () => {
	const destroyReq = (context: JsonFixtureObject = {}) =>
		req({
			action: "hobo:resource.delete",
			context: { costEstimateUsd: 0, ...context },
		});

	it("denies a destroy with no grant anywhere and emits a support event", () => {
		const result = evaluateAgentGuardrail({
			request: destroyReq(),
			policy: policy({ actionClasses: { destroy: "auto-allow" } }),
		});
		expect(result.decision.effect).toBe("deny");
		expect(result.decision.reason).toBe(
			"destroy denied without explicit grant",
		);
		expect(result.events.some((e) => e.type === "agent.DestroyDenied")).toBe(
			true,
		);
	});

	it("accepts a grant from the policy, from context.destroyGrant, or context.destroyGranted", () => {
		const cases: Array<[string, JsonFixtureObject, JsonFixtureObject]> = [
			["policy grant", { destroyGrant: { granted: true, grantId: "g-1" } }, {}],
			["context grant object", {}, { destroyGrant: { granted: true } }],
			["context boolean", {}, { destroyGranted: true }],
		];
		for (const [label, policyOverrides, context] of cases) {
			const result = evaluateAgentGuardrail({
				request: destroyReq(context),
				policy: policy({
					actionClasses: { destroy: "auto-allow" },
					...policyOverrides,
				}),
			});
			expect(result.decision.effect, label).toBe("allow");
		}
	});

	it("requires a literal true from the context channels too", () => {
		for (const context of [
			{ destroyGrant: { granted: "true" } },
			{ destroyGranted: "true" },
			{ destroyGrant: {} },
			{ destroyGranted: 1 },
		]) {
			expect(
				evaluateAgentGuardrail({
					request: destroyReq(context),
					policy: policy({ actionClasses: { destroy: "auto-allow" } }),
				}).decision.effect,
			).toBe("deny");
		}
	});

	it("still applies the action-class gate on top of a valid destroy grant", () => {
		const result = evaluateAgentGuardrail({
			request: destroyReq({ destroyGranted: true }),
			policy: policy(),
		});
		expect(result.decision.effect).toBe("deny");
	});

	it("leaves non-destroy actions untouched by the destroy gate", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(result.events.some((e) => e.type === "agent.DestroyDenied")).toBe(
			false,
		);
	});
});

describe("evaluateAgentGuardrail — spend cap gate", () => {
	const priced = (costEstimateUsd: number) =>
		req({ action: "hobo:camp:list", context: { costEstimateUsd } });

	it("is inert when the policy has no cap", () => {
		const result = evaluateAgentGuardrail({
			request: priced(1_000_000),
			policy: policy({ spendCapUsd: null }),
		});
		expect(result.decision.effect).toBe("allow");
		expect(result.events.some((e) => e.type === "spend.CapGateEvaluated")).toBe(
			false,
		);
	});

	it("is inert for a zero or negative estimate even over the cap", () => {
		for (const cost of [0, -5]) {
			const result = evaluateAgentGuardrail({
				request: priced(cost),
				policy: policy({ spendCapUsd: 1 }),
				meteringView: { scopeCosts: { [`agent:${AGENT_ID}`]: 999 } },
			});
			expect(result.decision.effect).toBe("allow");
		}
	});

	it("allows a projection exactly at the cap", () => {
		const result = evaluateAgentGuardrail({
			request: priced(10),
			policy: policy({ spendCapUsd: 50 }),
			meteringView: { scopeCosts: { [`agent:${AGENT_ID}`]: 40 } },
		});
		expect(result.events[0].audit.projectedSpendUsd).toBe(50);
		expect(result.decision.effect).toBe("allow");
	});

	it("raises a cap obligation one cent over the cap", () => {
		const result = evaluateAgentGuardrail({
			request: priced(10.01),
			policy: policy({ spendCapUsd: 50 }),
			meteringView: { scopeCosts: { [`agent:${AGENT_ID}`]: 40 } },
		});
		expect(result.decision.effect).toBe("require-approval");
		expect(result.decision.reason).toBe("agent spendCapUsd requires approval");
		const obligation = result.decision.obligations[0];
		expect(obligation.kind).toBe("spend.agent-cap-approval");
		expect(obligation.id).toBe(`spend-cap:${AGENT_ID}:hobo:camp:list`);
		expect(obligation.spendCapUsd).toBe(50);
		expect(obligation.projectedSpendUsd).toBe(50.01);
		expect(
			result.events.some(
				(e) =>
					e.type === "spend.CapGateEvaluated" && e.data.capExceeded === true,
			),
		).toBe(true);
	});

	it("clears the cap with an approval from an allowed approver", () => {
		const result = evaluateAgentGuardrail({
			request: priced(100),
			policy: policy({ spendCapUsd: 50 }),
			approval: {
				decision: "approved",
				approverId: "user:platform-admin",
				approvedAt: "2026-07-01T00:00:00.000Z",
			},
		});
		expect(result.decision.effect).toBe("allow");
		expect(result.decision.approvals[0].kind).toBe("spend.agent-cap-approval");
		expect(result.decision.approvals[0].projectedSpendUsd).toBe(100);
	});

	it("denies on a spend approval denial or a disallowed approver", () => {
		for (const [approverId, decision, reason] of [
			[
				"user:platform-admin",
				"denied",
				"approval denied by user:platform-admin",
			],
			["user:intern", "approved", "user:intern is not an allowed approver"],
		] as const) {
			const result = evaluateAgentGuardrail({
				request: priced(100),
				policy: policy({ spendCapUsd: 50 }),
				approval: {
					decision,
					approverId,
					approvedAt: "2026-07-01T00:00:00.000Z",
				},
			});
			expect(result.decision.effect).toBe("deny");
			expect(result.decision.reason).toBe(reason);
		}
	});

	it("both gates can fire, and the destroy reason wins", () => {
		const result = evaluateAgentGuardrail({
			request: req({
				action: "hobo:resource.delete",
				context: { costEstimateUsd: 100 },
			}),
			policy: policy({ spendCapUsd: 1 }),
		});
		expect(result.decision.effect).toBe("deny");
		expect(result.decision.reason).toBe(
			"destroy denied without explicit grant",
		);
		expect(result.decision.violations.length).toBeGreaterThan(1);
	});

	it("a violation outranks an obligation in the final effect", () => {
		const result = evaluateAgentGuardrail({
			request: req({
				action: "hobo:admin:x",
				context: { costEstimateUsd: 100 },
			}),
			policy: policy({ spendCapUsd: 1 }),
		});
		expect(result.decision.effect).toBe("deny");
	});
});

describe("evaluateAgentGuardrail — emitted evidence", () => {
	it("stamps the guardrail engine id and a scoped policy id", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(result.decision.evidence.engine).toBe(AGENT_GUARDRAILS_ENGINE_ID);
		expect(result.decision.evidence.policyIds).toEqual([
			`agent-guardrail:${AGENT_ID}`,
		]);
		expect(result.schemaVersion).toBe(AGENT_GUARDRAILS_SCHEMA_VERSION);
	});

	it("puts policy.Decided first and the guardrail outcome last", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(result.events[0].type).toBe("policy.Decided");
		expect(result.events.at(-1)?.type).toBe("agent.GuardrailCleared");
	});

	it("prefers context.actorId, then delegatedBy, then the subject id", () => {
		const withActor = evaluateAgentGuardrail({
			request: req({
				action: "hobo:camp:list",
				context: { actorId: "user:on-call" },
			}),
			policy: policy(),
		});
		expect(withActor.events[0].audit.actorId).toBe("user:on-call");

		const withDelegate = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(withDelegate.events[0].audit.actorId).toBe("user:platform-admin");

		const bare = evaluateAgentGuardrail({
			request: req({
				action: "hobo:camp:list",
				subject: { kind: "agent", id: "agent:solo" },
			}),
			policy: policy(),
		});
		expect(bare.events[0].audit.actorId).toBe("agent:solo");
	});

	it("uses the request's correlationId and occurredAt when present", () => {
		const result = evaluateAgentGuardrail({
			request: req({
				action: "hobo:camp:list",
				context: {
					correlationId: "corr-1",
					occurredAt: "2026-09-09T00:00:00.000Z",
				},
			}),
			policy: policy(),
		});
		const cleared = result.events.at(-1);
		expect(cleared?.correlationId).toBe("corr-1");
		expect(cleared?.occurredAt).toBe("2026-09-09T00:00:00.000Z");
	});

	it("falls back to the input hash as a correlation id", () => {
		const result = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(result.events.at(-1)?.correlationId).toBe(
			result.decision.evidence.inputHash,
		);
	});
});

describe("rebuildAgentGuardrailState", () => {
	const decided = (data: JsonFixtureObject) => ({
		type: "policy.Decided",
		seq: 1,
		data,
	});

	it("sorts events by seq before folding", () => {
		const state = rebuildAgentGuardrailState([
			{ type: "agent.GuardrailCleared", seq: 2, data: { canProceed: true } },
			decided({ effect: "allow", reason: "ok", obligations: [] }),
		]);
		expect(state.policyDecision?.effect).toBe("allow");
		expect(state.canProceed).toBe(true);
	});

	it("treats a missing seq as zero rather than throwing", () => {
		const state = rebuildAgentGuardrailState([
			{ type: "agent.GuardrailCleared", data: { canProceed: true } },
			decided({ effect: "allow", reason: "ok", obligations: [] }),
		]);
		expect(state.policyDecision).not.toBeNull();
	});

	it("does not mutate the caller's array", () => {
		const events = [
			{ type: "agent.GuardrailCleared", seq: 2, data: { canProceed: true } },
			decided({ effect: "allow", reason: "ok", obligations: [] }),
		];
		rebuildAgentGuardrailState(events);
		expect(events[0].type).toBe("agent.GuardrailCleared");
	});

	it("a blocked event forces canProceed false", () => {
		const state = rebuildAgentGuardrailState([
			decided({ effect: "deny", reason: "no", obligations: [] }),
			{ type: "agent.GuardrailBlocked", seq: 2, data: { canProceed: false } },
		]);
		expect(state.blocked).not.toBeNull();
		expect(state.canProceed).toBe(false);
	});

	it("a cleared event requires a literal true", () => {
		expect(
			rebuildAgentGuardrailState([
				{ type: "agent.GuardrailCleared", seq: 2, data: { canProceed: "yes" } },
			]).canProceed,
		).toBe(false);
	});

	it("indexes obligation satisfactions by id and ignores unknown event types", () => {
		const state = rebuildAgentGuardrailState([
			{ type: "policy.ObligationSatisfied", seq: 3, data: { id: "o-1" } },
			{ type: "some.Other", seq: 4, data: {} },
		]);
		expect(state.obligationsSatisfied.get("o-1")).toEqual({ id: "o-1" });
		expect(state.canProceed).toBe(false);
	});

	it("starts from a fully closed state", () => {
		const state = rebuildAgentGuardrailState([]);
		expect(state).toMatchObject({
			policyDecision: null,
			blocked: null,
			cleared: null,
			canProceed: false,
		});
		expect(state.obligationsSatisfied.size).toBe(0);
	});
});

describe("canAgentProceed", () => {
	function blockedRun() {
		return evaluateAgentGuardrail({ request: req(), policy: policy() });
	}

	it("refuses when there is no policy.Decided at all", () => {
		expect(canAgentProceed([])).toEqual({
			canProceed: false,
			reason: "missing policy.Decided",
		});
	});

	it("refuses a denied decision and surfaces its reason", () => {
		const run = evaluateAgentGuardrail({
			request: req({ action: "hobo:admin:x" }),
			policy: policy(),
		});
		expect(canAgentProceed(run.events)).toEqual({
			canProceed: false,
			reason: run.decision.reason,
		});
	});

	it("refuses a require-approval decision with no satisfaction event", () => {
		const run = blockedRun();
		const [obligation] = run.decision.obligations;
		expect(canAgentProceed(run.events)).toEqual({
			canProceed: false,
			reason: `approval obligation ${obligation.id} unsatisfied`,
		});
	});

	it("releases on a satisfaction that matches id, effectRef, agentId and action", () => {
		const run = blockedRun();
		const obligation = run.decision.obligations[0];
		const result = canAgentProceed([
			...run.events,
			{
				type: "policy.ObligationSatisfied",
				seq: 3,
				data: {
					id: obligation.id,
					effectRef: obligation.effectRef,
					agentId: obligation.agentId,
					action: obligation.action,
				},
			},
		]);
		expect(result).toEqual({ canProceed: true, reason: "approval satisfied" });
	});

	it("refuses a satisfaction that mismatches any bound field", () => {
		const run = blockedRun();
		const obligation = run.decision.obligations[0];
		for (const override of [
			{ effectRef: "agent-guardrail:other:action" },
			{ agentId: "tenant-b/agent" },
			{ action: "hobo:camp:list" },
			{ id: "approval:other" },
		]) {
			const result = canAgentProceed([
				...run.events,
				{
					type: "policy.ObligationSatisfied",
					seq: 3,
					data: {
						id: obligation.id,
						effectRef: obligation.effectRef,
						agentId: obligation.agentId,
						action: obligation.action,
						...override,
					},
				},
			]);
			expect(result.canProceed, JSON.stringify(override)).toBe(false);
		}
	});

	it("accepts a satisfaction for an obligation that carries no action", () => {
		const run = evaluateAgentGuardrail({
			request: req({
				action: "hobo:camp:list",
				context: { costEstimateUsd: 100 },
			}),
			policy: policy({ spendCapUsd: 1 }),
		});
		const obligation = run.decision.obligations[0];
		expect(obligation.kind).toBe("spend.agent-cap-approval");
		expect(obligation.action).toBeUndefined();
		expect(
			canAgentProceed([
				...run.events,
				{
					type: "policy.ObligationSatisfied",
					seq: 3,
					data: {
						id: obligation.id,
						effectRef: obligation.effectRef,
						agentId: obligation.agentId,
					},
				},
			]),
		).toEqual({ canProceed: true, reason: "approval satisfied" });
	});

	it("refuses a require-approval decision carrying no approval obligation", () => {
		expect(
			canAgentProceed([
				{
					type: "policy.Decided",
					seq: 1,
					data: {
						effect: "require-approval",
						reason: "r",
						obligations: [{ kind: "notify" }],
					},
				},
			]),
		).toEqual({ canProceed: false, reason: "missing approval obligation" });
	});

	it("releases an allowed decision only once a cleared event says so", () => {
		const run = evaluateAgentGuardrail({
			request: req({ action: "hobo:camp:list" }),
			policy: policy(),
		});
		expect(canAgentProceed(run.events)).toEqual({
			canProceed: true,
			reason: run.decision.reason,
		});
		expect(
			canAgentProceed(
				run.events.filter((e) => e.type !== "agent.GuardrailCleared"),
			),
		).toEqual({ canProceed: false, reason: "guardrail not cleared" });
	});
});
