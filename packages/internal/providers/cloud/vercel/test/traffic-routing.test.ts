import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseRoutingPlan, type RoutingPlan } from "@hobo/core";
import type { JsonObject } from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { fetchFromTransport, pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import { createVercelTrafficRouting } from "../src/traffic-routing.js";
import {
	type FakeRouting,
	fakeVercelRouting,
} from "./support/fake-vercel-routing.js";

const PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-vercel-project-resources.pact.json",
		import.meta.url,
	),
);
const PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

const CUSTOMER_ROUTE = {
	id: "customer-docs",
	name: "Docs",
	enabled: true,
	route: { src: "/docs", dest: "https://docs.example.test" },
};
const CUSTOMER_CONFIG = {
	target: "production",
	stages: [
		{ targetPercentage: 5, requireApproval: true },
		{ targetPercentage: 100, requireApproval: false },
	],
};
const HOBO_CONFIG = {
	target: "production",
	stages: [
		{ targetPercentage: 25, requireApproval: false },
		{ targetPercentage: 100, requireApproval: false },
	],
};

function rewrites(paths: readonly string[], tenantId = "tenant-a") {
	const rules = paths.map((pathPrefix, index) => ({
		match: { pathPrefix },
		weightStrategy: "static",
		backends: [
			{
				id: `backend:${index}`,
				service: "api",
				weight: 100,
				endpoint: "https://api.example.test",
			},
		],
	}));
	return parseRoutingPlan({
		planId: "plan:checkout:rewrites",
		intent: { service: "checkout", tenantId, rules },
		backends: rules.flatMap(({ backends }) => backends),
		createdAt: "2026-08-03T15:00:00.000Z",
	});
}

function canary(): RoutingPlan {
	const backends = [
		{ id: "backend:stable", service: "checkout", weight: 75 },
		{ id: "backend:canary", service: "checkout", weight: 25 },
	];
	return parseRoutingPlan({
		planId: "plan:checkout:canary",
		intent: {
			service: "checkout",
			tenantId: "tenant-a",
			rules: [{ weightStrategy: "static", backends }],
		},
		backends,
		createdAt: "2026-08-03T15:00:00.000Z",
	});
}

const adapter = (vercel: Pick<FakeRouting, "fetchImpl">) =>
	createVercelTrafficRouting({
		token: "test-token",
		projectIdOrName: "prj_checkout",
		deploymentIdsByBackend: {
			"backend:stable": "dpl_stable",
			"backend:canary": "dpl_canary",
		},
		fetchImpl: vercel.fetchImpl,
	});

const ids = (routes: readonly JsonObject[]) => routes.map(({ id }) => id);

describe("Vercel project routes HoBo did not create", () => {
	it("survive an apply and a revoke", async () => {
		const vercel = fakeVercelRouting({ live: [CUSTOMER_ROUTE] });
		const routing = adapter(vercel);
		const plan = rewrites(["/api"]);

		await expect(routing.apply(plan)).resolves.toMatchObject({
			realized: "full",
		});
		expect(vercel.live).toHaveLength(2);
		expect(vercel.live[0]).toEqual(CUSTOMER_ROUTE);
		await expect(routing.status(plan.planId)).resolves.toMatchObject({
			active: true,
		});

		await expect(routing.revoke(plan.planId)).resolves.toEqual({
			ok: true,
			notes: [],
		});
		expect(vercel.live).toEqual([CUSTOMER_ROUTE]);
	});

	it("are refused when one holds the id HoBo would write", async () => {
		const first = fakeVercelRouting();
		await adapter(first).apply(rewrites(["/api"]));
		const { description: _mark, ...unmarked } = first.live[0] ?? {};
		const vercel = fakeVercelRouting({ live: [unmarked] });

		await expect(
			adapter(vercel).apply(rewrites(["/api"])),
		).resolves.toMatchObject({ realized: "none", unmet: ["route-ownership"] });
		expect(vercel.live).toEqual([unmarked]);
		expect(vercel.calls).not.toContain("PUT /routes");
	});

	it("stay in place when their mark was removed after the apply", async () => {
		const vercel = fakeVercelRouting();
		const routing = adapter(vercel);
		const plan = rewrites(["/api"]);
		await routing.apply(plan);
		vercel.live = vercel.live.map((route) => ({
			...route,
			description: "edited by hand",
		}));

		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: false,
			notes: [expect.stringMatching(/no longer carries HoBo's mark/u)],
		});
		expect(vercel.live).toHaveLength(1);
	});

	it("belong to another tenant even under the same plan id", async () => {
		const vercel = fakeVercelRouting();
		await adapter(vercel).apply(rewrites(["/api"], "tenant-a"));
		await adapter(vercel).apply(rewrites(["/api"], "tenant-b"));
		expect(new Set(ids(vercel.live)).size).toBe(2);
	});

	it.each(["apply", "revoke"] as const)(
		"are not promoted by %s when somebody else staged them",
		async (operation) => {
			const vercel = fakeVercelRouting();
			const routing = adapter(vercel);
			const plan = rewrites(["/api"]);
			if (operation === "revoke") await routing.apply(plan);
			const live = vercel.live;
			vercel.staged = [...live, CUSTOMER_ROUTE];

			const result =
				operation === "apply"
					? await routing.apply(plan)
					: await routing.revoke(plan.planId);

			expect(result.notes.join(" ")).toMatch(
				/holds changes HoBo did not make/u,
			);
			expect(vercel.live).toEqual(live);
			expect(vercel.staged).toEqual([...live, CUSTOMER_ROUTE]);
		},
	);
});

describe("Vercel project routes HoBo created", () => {
	it.each(["PUT /routes", "POST /routes/versions"])(
		"are recognised by a new adapter after the answer to %s is lost",
		async (call) => {
			const vercel = fakeVercelRouting({ live: [CUSTOMER_ROUTE] });
			vercel.loseAnswerTo(call);
			const plan = rewrites(["/api"]);
			await expect(adapter(vercel).apply(plan)).resolves.toMatchObject({
				realized: "none",
			});

			await expect(adapter(vercel).apply(plan)).resolves.toMatchObject({
				realized: "full",
			});
			expect(vercel.live).toHaveLength(2);
			expect(vercel.staged).toBeNull();
		},
	);

	it.each(["DELETE /routes", "POST /routes/versions"])(
		"are revoked after the answer to %s is lost",
		async (call) => {
			const vercel = fakeVercelRouting({ live: [CUSTOMER_ROUTE] });
			const routing = adapter(vercel);
			const plan = rewrites(["/api"]);
			await routing.apply(plan);
			vercel.loseAnswerTo(call);
			await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
				ok: false,
			});

			await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
				ok: true,
			});
			expect(vercel.live).toEqual([CUSTOMER_ROUTE]);
		},
	);

	it("promotes the removal it staged when the promotion was refused", async () => {
		const vercel = fakeVercelRouting({ live: [CUSTOMER_ROUTE] });
		const routing = adapter(vercel);
		const plan = rewrites(["/api"]);
		await routing.apply(plan);
		vercel.refuseOnce("POST /routes/versions", 500);
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: false,
		});

		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: true,
		});
		expect(vercel.live).toEqual([CUSTOMER_ROUTE]);
	});

	it("are removed when a later version of the plan drops their rule", async () => {
		const vercel = fakeVercelRouting({ live: [CUSTOMER_ROUTE] });
		await adapter(vercel).apply(rewrites(["/api", "/old"]));
		expect(vercel.live).toHaveLength(3);

		await expect(
			adapter(vercel).apply(rewrites(["/api"])),
		).resolves.toMatchObject({ realized: "full" });
		expect(vercel.live).toHaveLength(2);
		expect(vercel.live[0]).toEqual(CUSTOMER_ROUTE);
	});
});

describe("a Vercel rolling-release configuration", () => {
	it("is refused when HoBo did not write it", async () => {
		const vercel = fakeVercelRouting({ rollingRelease: CUSTOMER_CONFIG });
		await expect(adapter(vercel).apply(canary())).resolves.toMatchObject({
			realized: "none",
			unmet: ["rolling-release-config"],
		});
		expect(vercel.rollingRelease).toEqual(CUSTOMER_CONFIG);
		expect(vercel.calls).toEqual(["GET /rolling-release/config"]);
	});

	it("stays after a revoke when it already matched the plan", async () => {
		const vercel = fakeVercelRouting({ rollingRelease: HOBO_CONFIG });
		const routing = adapter(vercel);
		const plan = canary();
		await expect(routing.apply(plan)).resolves.toMatchObject({
			realized: "full",
		});
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: false,
		});
		expect(vercel.rollingRelease).toEqual(HOBO_CONFIG);
	});

	it("stays after a revoke when it was replaced after the apply", async () => {
		const vercel = fakeVercelRouting();
		const routing = adapter(vercel);
		const plan = canary();
		await routing.apply(plan);
		vercel.rollingRelease = CUSTOMER_CONFIG;
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: false,
		});
		expect(vercel.rollingRelease).toEqual(CUSTOMER_CONFIG);
	});

	it.each(["PATCH /rolling-release/config", "POST /rolling-release/start"])(
		"is still HoBo's after the answer to %s is lost",
		async (call) => {
			const vercel = fakeVercelRouting();
			const routing = adapter(vercel);
			const plan = canary();
			vercel.loseAnswerTo(call);
			await expect(routing.apply(plan)).resolves.toMatchObject({
				realized: "none",
			});
			await expect(routing.apply(plan)).resolves.toMatchObject({
				realized: "full",
			});
			await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
				ok: true,
			});
			expect(vercel.rollingRelease).toBeNull();
		},
	);
});

describe("the hand-authored Vercel routing pact", () => {
	it("holds every call of an apply and a revoke of project routes", async () => {
		const world = pactBackedTransport(PACT);
		const routing = adapter({
			fetchImpl: fetchFromTransport(world.transport),
		});
		const plan = rewrites(["/api"]);
		await expect(routing.apply(plan)).resolves.toMatchObject({
			realized: "full",
		});
		await expect(routing.revoke(plan.planId)).resolves.toMatchObject({
			ok: true,
		});
		expect(world.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
			"GET /v1/projects/prj_checkout/routes/versions",
			"GET /v1/projects/prj_checkout/routes",
			"PUT /v1/projects/prj_checkout/routes",
			"POST /v1/projects/prj_checkout/routes/versions",
			"GET /v1/projects/prj_checkout/routes/versions",
			"GET /v1/projects/prj_checkout/routes",
			"DELETE /v1/projects/prj_checkout/routes",
			"POST /v1/projects/prj_checkout/routes/versions",
		]);
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	});
});
