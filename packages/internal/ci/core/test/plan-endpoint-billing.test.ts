import { randomUUID } from "node:crypto";
import { createBoundedFetchTransport, parseTenantId } from "@hobo/core";
import {
	BILLABLE_USAGE,
	createPostgresTenantBilling,
} from "@hobo/economics-billing";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
	CI_PLAN_PAUSE_MS,
	type CiPlanEndpointResponse,
	createCiPlanClient,
	createCiPlanEndpoint,
} from "../src/plan-endpoint.js";
import { servePlanEndpoint } from "./support/plan-host.js";

const connectionString = process.env.HOBO_TEST_POSTGRES_URL;
const TOKEN = "synthetic-plan-token-0123456789abcdef";
const AT = "2026-10-30T12:00:00Z";

it.skipIf(!connectionString)(
	"bills a finished job once when replies are lost and the host restarts",
	async () => {
		await using cleanup = new AsyncDisposableStack();
		const pool = new Pool({ connectionString, max: 4 });
		cleanup.defer(() => pool.end());
		let now = AT;
		const billing = createPostgresTenantBilling({ pool, now: () => now });
		const tenantId = parseTenantId(`tenant-${randomUUID()}`);
		const planId = `fixture-${randomUUID()}`;
		await billing.publishPlan({
			planId,
			revision: 1,
			currency: "USD",
			baseFeeMinor: 0,
			discountBasisPoints: 0,
			platformFeeBasisPoints: 0,
			meters: [
				{
					...BILLABLE_USAGE.compute,
					category: "CI compute",
					includedQuantity: "0",
					unitPriceMinor: "1",
					limitQuantity: "400",
				},
				{
					...BILLABLE_USAGE.egress,
					category: "CI egress",
					includedQuantity: "0",
					unitPriceMinor: "100",
				},
			],
		});
		await billing.subscribe({
			tenantId,
			planId,
			planRevision: 1,
			effectivePeriod: "2026-10",
		});
		const start = () =>
			servePlanEndpoint(
				createCiPlanEndpoint({
					plan: { admission: billing, metering: billing },
					token: TOKEN,
					onFailure: () => {},
				}),
			);
		const clientOf = (origin: string) =>
			createCiPlanClient({
				origin,
				token: TOKEN,
				http: createBoundedFetchTransport({ fetchImpl: fetch }),
				nowMs: () => 0,
			});
		const admission = (id: string) => ({
			tenantId,
			admissionKey: `ci:${id}`,
			at: AT,
			usage: [
				{ ...BILLABLE_USAGE.compute, quantity: 300 },
				{ ...BILLABLE_USAGE.egress, quantity: 1 },
			],
			attribution: { run: id },
		});
		const settlement = {
			tenantId,
			admissionKey: "ci:lease-1",
			run: "lease-1",
			resource: `offer-${"1".repeat(300)}`,
			completedAt: "2026-10-30T12:03:00Z",
			computeSeconds: 180,
			egressGb: 0.5,
		};

		const first = await start();
		first.loseNextReply();
		await expect(
			clientOf(first.origin).admission.admit(admission("lease-1")),
		).rejects.toMatchObject({ code: "plan-unavailable" });
		const client = clientOf(first.origin);
		expect(await client.admission.admit(admission("lease-1"))).toMatchObject({
			verdict: "allow",
			admission: "existing",
		});
		expect(await client.admission.admit(admission("lease-2"))).toMatchObject({
			verdict: "deny",
			code: "plan.limit-exceeded",
		});
		await first.close();
		await expect(client.settle(settlement)).rejects.toMatchObject({
			code: "plan-unavailable",
		});

		const second = await start();
		cleanup.defer(() => second.close());
		const again = clientOf(second.origin);
		second.loseNextReply();
		await expect(again.settle(settlement)).rejects.toMatchObject({
			code: "plan-unavailable",
		});
		await again.settle(settlement);
		await again.settle({ ...settlement, resource: "github" });
		expect(await again.admission.release(admission("lease-1"))).toBe(false);
		await expect(
			again.admission.admit(admission("lease-1")),
		).rejects.toMatchObject({ code: "admission-released" });

		now = "2026-11-01T00:00:00Z";
		const invoice = await billing.closePeriod({
			tenantId,
			periodId: "2026-10",
		});
		expect(
			invoice.lines.map((line) => [
				line.category,
				line.quantity,
				line.amountMinor,
			]),
		).toEqual(
			expect.arrayContaining([
				["CI compute", "180", 180],
				["CI egress", "0.5", 50],
			]),
		);
		expect(invoice.totalMinor).toBe(230);
	},
);

describe("a plan host that does not answer for one account", () => {
	it("is not asked again for that account until the pause ends", async () => {
		const asked: string[] = [];
		let nowMs = 0;
		const { admission } = createCiPlanClient({
			origin: "https://plans.example",
			token: TOKEN,
			nowMs: () => nowMs,
			http: async ({ body }) => {
				const { tenantId } = JSON.parse(body ?? "");
				asked.push(tenantId);
				return tenantId !== "up"
					? { status: tenantId === "down" ? 503 : 400, headers: {}, body: "" }
					: {
							status: 200,
							headers: {},
							body: JSON.stringify({
								verdict: "allow",
								planId: "team",
								planRevision: 1,
								admission: "created",
							}),
						};
			},
		});
		const admit = (tenantId: string) =>
			admission
				.admit({
					tenantId: parseTenantId(tenantId),
					admissionKey: "ci:lease-1",
					at: AT,
					usage: [{ ...BILLABLE_USAGE.compute, quantity: 60 }],
				})
				.then(
					({ verdict }) => verdict,
					({ code }) => code,
				);
		expect([
			await admit("down"),
			await admit("down"),
			await admit("rejected"),
			await admit("rejected"),
			await admit("up"),
			await admit("up"),
		]).toEqual([
			"plan-unavailable",
			"plan-unavailable",
			"plan-unavailable",
			"plan-unavailable",
			"allow",
			"allow",
		]);
		nowMs = CI_PLAN_PAUSE_MS;
		await admit("down");
		expect(asked).toEqual(["down", "rejected", "rejected", "up", "up", "down"]);
	});

	it.each(["", "{}", '{"settled":true}', '{"verdict":"allow"}'])(
		"does not start work on the answer %j",
		async (body) => {
			const { admission } = createCiPlanClient({
				origin: "https://plans.example",
				token: TOKEN,
				nowMs: () => 0,
				http: async () => ({ status: 200, headers: {}, body }),
			});
			await expect(
				admission.admit({
					tenantId: parseTenantId("acct-1"),
					admissionKey: "ci:lease-1",
					at: AT,
					usage: [],
				}),
			).rejects.toMatchObject({ code: "plan-unavailable" });
		},
	);
});

it.each(["http://plans.example", "https://plans.example/v1", "plans.example"])(
	"does not send the token to %s",
	(origin) => {
		expect(() =>
			createCiPlanClient({
				origin,
				token: TOKEN,
				nowMs: () => 0,
				http: async () => ({ status: 200, headers: {}, body: "" }),
			}),
		).toThrow("https origin");
	},
);

it("refuses a request it cannot serve and reports a ledger failure", async () => {
	const failures: string[] = [];
	const down = async () => {
		throw new Error("ledger down");
	};
	const endpoint = createCiPlanEndpoint({
		plan: {
			admission: { admit: down, release: down },
			metering: { sinkId: "down", emit: down },
		},
		token: TOKEN,
		onFailure: (operation) => failures.push(operation),
	});
	const release = {
		method: "POST",
		path: "/v1/ci/plan/release",
		authorization: `Bearer ${TOKEN}`,
		body: JSON.stringify({ tenantId: "acct-1", admissionKey: "ci:lease-1" }),
	};
	const cases: [
		Partial<typeof release> | { authorization: undefined },
		CiPlanEndpointResponse["status"],
	][] = [
		[{}, 503],
		[{ authorization: undefined }, 401],
		[{ authorization: `Bearer ${TOKEN}x` }, 401],
		[{ method: "GET" }, 405],
		[{ path: "/v1/ci/plan/close" }, 404],
		[{ path: "/" }, 404],
		[{ body: "{" }, 400],
		[{ body: '{"tenantId":"acct-1","admissionKey":"hosting-1"}' }, 400],
		[{ body: " ".repeat(20_000) }, 413],
	];
	for (const [change, status] of cases)
		expect(await endpoint({ ...release, ...change })).toEqual({ status });
	expect(failures).toEqual(["release"]);
});
