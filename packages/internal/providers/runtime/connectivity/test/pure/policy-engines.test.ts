import { createMeteringBus, parseTenantId } from "@hobo/core";
import {
	createInMemoryMeteringSink,
	createTagAclPolicyEngine,
} from "@hobo/fleet-network";
import { afterEach, describe, expect, it } from "vitest";
import {
	createOpaPolicyEngine,
	SAMPLE_HOBO_AUTHZ_REGO,
} from "../../src/policy/opa-engine.js";
import {
	evaluateRegoLite,
	HOBO_DEFAULT_POLICY_DOCUMENT,
	parseRegoLiteDocument,
} from "../../src/policy/rego-lite.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

describe("tag ACL policy (pure)", () => {
	it("denies cross-tenant and meters evaluations", async () => {
		const sink = createInMemoryMeteringSink();
		const bus = createMeteringBus([sink]);
		const engine = createTagAclPolicyEngine({ metering: bus });
		const allow = await engine.evaluate({
			subject: {
				identity: "j1",
				tenantId: parseTenantId("acme"),
				tags: ["role:junction", "env:development"],
			},
			action: "junction.join",
			resource: {
				kind: "junction",
				id: "j1",
				tenantId: parseTenantId("acme"),
				tags: ["env:development"],
			},
		});
		expect(allow.effect).toBe("allow");

		const deny = await engine.evaluate({
			subject: {
				identity: "j1",
				tenantId: parseTenantId("acme"),
				tags: ["role:junction", "env:development"],
			},
			action: "name.resolve",
			resource: {
				kind: "endpoint",
				id: "web",
				tenantId: parseTenantId("other"),
				tags: ["env:development"],
			},
		});
		expect(deny.effect).toBe("deny");
		expect(sink.events.some((e) => e.eventType === "policy.evaluate")).toBe(
			true,
		);
	});
});

describe("rego-lite + OPA local fallback (pure)", () => {
	it("evaluates structured allow/deny rules without HTTP", async () => {
		const doc = parseRegoLiteDocument({
			default: "deny",
			rules: [
				{
					effect: "allow",
					when: { sameTenant: true, subjectTagsAny: ["role:junction"] },
					reason: "junction same tenant",
				},
			],
		});
		const allow = evaluateRegoLite(doc, {
			subject: {
				identity: "j1",
				tenantId: parseTenantId("acme"),
				tags: ["role:junction"],
			},
			action: "junction.join",
			resource: {
				kind: "junction",
				id: "j1",
				tenantId: parseTenantId("acme"),
			},
		});
		expect(allow.effect).toBe("allow");

		const engine = createOpaPolicyEngine({
			policyDocument: HOBO_DEFAULT_POLICY_DOCUMENT,
		});
		const deny = await engine.evaluate({
			subject: {
				identity: "x",
				tenantId: parseTenantId("a"),
				tags: [],
			},
			action: "read",
			resource: {
				kind: "x",
				id: "1",
				tenantId: parseTenantId("b"),
			},
		});
		expect(deny.effect).toBe("deny");
		expect(SAMPLE_HOBO_AUTHZ_REGO).toContain("package hobo.authz");
	});

	it("falls back to rego-like tenant isolation when no opaUrl", async () => {
		const engine = createOpaPolicyEngine({});
		const deny = await engine.evaluate({
			subject: {
				identity: "u",
				tenantId: parseTenantId("acme"),
				tags: [],
			},
			action: "read",
			resource: {
				kind: "x",
				id: "1",
				tenantId: parseTenantId("other"),
			},
		});
		expect(deny.effect).toBe("deny");
	});
});
