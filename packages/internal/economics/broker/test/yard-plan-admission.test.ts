import {
	type PlanAdmission,
	type PlanAdmissionReference,
	type PlanAdmissionRequest,
	parseTenantId,
} from "@hobo/core";
import { expect, it } from "vitest";
import {
	createLocalHostCatalog,
	LOCAL_HOST_PROVIDER_ID,
} from "../src/local-host.js";
import {
	buildDeploymentRequestFromParts,
	resolveBindleDeployment,
	type YardFirstPlacementDeps,
} from "../src/yard-placement/deploy.js";
import { placementYard } from "./support/placement-yard.js";

const usage = [
	{ eventType: "deployment.apply", unit: "count", quantity: 1 },
] as const;

function request() {
	return buildDeploymentRequestFromParts({
		bindleName: "shop",
		ownerTenantId: "acme",
		yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
		selectionMode: "compatible-or-generate",
		resources: [{ resourceId: "api", port: "hobo:http-service", features: [] }],
	});
}

function hosting(overrides: Partial<PlanAdmission> = {}, authorized = true) {
	const calls: string[] = [];
	const admitted: PlanAdmissionRequest[] = [];
	const released: PlanAdmissionReference[] = [];
	const deps: YardFirstPlacementDeps = {
		brokerId: "broker:test",
		catalog: createLocalHostCatalog("test"),
		authorizeLocalHosting(input) {
			calls.push("authorize");
			if (!authorized) return undefined;
			return {
				schemaVersion: "hobo.local-hosting-proof/v1",
				bindingDigest: input.bindingDigest,
				effect: "allow",
				obligationsSatisfied: true,
				policyHash: `sha256:${"a".repeat(64)}`,
				evidenceRef: "local-policy:test",
				liabilityBoundMicros: 0,
			};
		},
		planAdmission: {
			usage: () => usage,
			now: () => "2026-10-15T00:00:00Z",
			admission: {
				async admit(input) {
					calls.push("plan");
					admitted.push(input);
					return {
						verdict: "allow",
						planId: "fixture",
						planRevision: 2,
						admission: "created",
					};
				},
				async release(reference) {
					released.push(reference);
					return true;
				},
				...overrides,
			},
		},
	};
	return { deps, calls, admitted, released };
}

it("asks the tenant's plan first and returns the admission to the host", async () => {
	const { deps, calls, admitted, released } = hosting();
	const deployment = request();
	const result = await resolveBindleDeployment(deployment, deps);
	const reference = {
		tenantId: parseTenantId("acme"),
		admissionKey: `hosting:broker:test:${deployment.requestId}`,
	};
	expect(result.outcome).toBe("resolved");
	expect(result.plan).toEqual({
		...reference,
		planId: "fixture",
		planRevision: 2,
	});
	expect(calls).toEqual(["plan", "authorize"]);
	expect(admitted).toEqual([
		{
			...reference,
			at: "2026-10-15T00:00:00Z",
			usage,
			attribution: { bindle: "shop" },
		},
	]);
	expect(released).toEqual([]);
});

it("rejects a deployment over the plan limit before any hosting step", async () => {
	const { deps, calls, released } = hosting({
		admit: async () => ({
			verdict: "deny",
			code: "plan.limit-exceeded",
			reason: "deployment limit reached",
		}),
	});
	const result = await resolveBindleDeployment(request(), deps);
	expect(result.reasons).toEqual([
		{
			plane: "plan",
			code: "plan.limit-exceeded",
			message: "deployment limit reached",
		},
	]);
	expect(result.events).toEqual([]);
	expect(calls).toEqual([]);
	expect(released).toEqual([]);
});

it("releases the admission when the deployment is rejected later", async () => {
	const { deps, admitted, released } = hosting({}, false);
	const result = await resolveBindleDeployment(request(), deps);
	expect(result.outcome).toBe("rejected");
	expect(result.plan).toBeUndefined();
	expect(released).toEqual([
		{
			tenantId: admitted[0]?.tenantId,
			admissionKey: admitted[0]?.admissionKey,
		},
	]);
});

it("fails closed when the plan ledger is unreachable", async () => {
	const { deps, calls, released } = hosting({
		admit: () => Promise.reject(new Error("ledger unreachable")),
	});
	const deployment = request();
	const result = await resolveBindleDeployment(deployment, deps);
	expect(result.reasons).toEqual([
		{
			plane: "plan",
			code: "plan-admission-unavailable",
			message: `ledger unreachable; hosting:broker:test:${deployment.requestId} may still be held for this tenant`,
		},
	]);
	expect(calls).toEqual([]);
	expect(released).toEqual([]);
});

it("reports an admission it could not release", async () => {
	const { deps } = hosting(
		{ release: () => Promise.reject(new Error("ledger unreachable")) },
		false,
	);
	const deployment = request();
	const result = await resolveBindleDeployment(deployment, deps);
	expect(result.plan?.admissionKey).toBe(
		`hosting:broker:test:${deployment.requestId}`,
	);
	expect(result.reasons).toContainEqual({
		plane: "plan",
		code: "plan-release-failed",
		message: `release plan admission hosting:broker:test:${deployment.requestId} for this tenant`,
	});
});

it("keeps the admission of an earlier resolution when a replay is rejected", async () => {
	const { deps, released } = hosting(
		{
			admit: async () => ({
				verdict: "allow",
				planId: "fixture",
				planRevision: 2,
				admission: "existing",
			}),
		},
		false,
	);
	const result = await resolveBindleDeployment(request(), deps);
	expect(result.outcome).toBe("rejected");
	expect(result.plan).toMatchObject({ planId: "fixture" });
	expect(released).toEqual([]);
});
