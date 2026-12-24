import type { CdContext } from "@hobo/cd-core";
import type { PageRequest } from "@hobo/cd-core/escalation";
import { describe, expect, it } from "vitest";
import {
	createPagerDutyReceiver,
	createPagerDutyRotation,
	readPagerDutyConfig,
} from "../src/index.js";
import {
	ADA,
	CONFIG,
	credentials,
	fakePagerDuty,
	GRACE,
	POLICY_ID,
	SERVICE,
} from "./pagerduty.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const ctx: CdContext = {
	tenant: "acme",
	principal: { kind: "service", id: "cd" },
	now: () => NOW,
};
const request: PageRequest = {
	escalationId: "cd-escalation-1",
	idempotencyKey: "cd-escalation-1:1",
	step: 1,
	responderId: ADA,
	title: "Checkout is failing",
};

function setup() {
	const pagerduty = fakePagerDuty(() => NOW);
	const deps = { config: CONFIG, credentials, http: pagerduty.http };
	return {
		pagerduty,
		rotation: createPagerDutyRotation(deps),
		receiver: createPagerDutyReceiver(deps),
	};
}

describe("rotation", () => {
	it("returns each person once at their lowest level", async () => {
		const { pagerduty, rotation } = setup();
		pagerduty.onCall = [
			{ user: GRACE, level: 3 },
			{ user: ADA, level: 1 },
			{ user: GRACE, level: 2 },
		];
		expect(
			await rotation.onCall({ rotationId: POLICY_ID, atMs: NOW }, ctx),
		).toEqual([
			{ responderId: GRACE, level: 2 },
			{ responderId: ADA, level: 1 },
		]);
	});

	it("reads every page of a large rotation", async () => {
		const { pagerduty, rotation } = setup();
		pagerduty.onCall = Array.from({ length: 150 }, (_, index) => ({
			user: `PUSER${index}`,
			level: 1,
		}));
		expect(
			await rotation.onCall({ rotationId: POLICY_ID, atMs: NOW }, ctx),
		).toHaveLength(150);
	});

	it("leaves out a shift that starts later in the window", async () => {
		const rotation = createPagerDutyRotation({
			config: CONFIG,
			credentials,
			http: async () => ({
				status: 200,
				headers: {},
				body: JSON.stringify({
					more: false,
					oncalls: [
						{
							user: { id: ADA },
							escalation_level: 1,
							start: "2026-12-23T00:00:00Z",
							end: "2026-12-23T12:00:00Z",
						},
						{
							user: { id: GRACE },
							escalation_level: 1,
							start: "2026-12-23T12:00:00Z",
							end: "2026-12-24T12:00:00Z",
						},
					],
				}),
			}),
		});
		const at = (atMs: number) =>
			rotation.onCall({ rotationId: POLICY_ID, atMs }, ctx);
		expect(await at(NOW)).toEqual([{ responderId: GRACE, level: 1 }]);
		expect(await at(NOW - 1)).toEqual([{ responderId: ADA, level: 1 }]);
	});
});

describe("receiver", () => {
	it("pages once when the answer to the first request was lost", async () => {
		const { pagerduty, receiver } = setup();
		pagerduty.fault = ({ method }) => (method === "POST" ? "lost" : undefined);
		await expect(receiver.page(request, ctx)).rejects.toMatchObject({
			code: "pagerduty-unavailable",
		});
		pagerduty.fault = undefined;
		expect(await receiver.page(request, ctx)).toEqual({
			status: "accepted",
			pageRef: "PINC1",
		});
		expect(pagerduty.incidents).toHaveLength(1);
		expect(pagerduty.paged()).toHaveLength(1);
	});

	it("does not page again when a new incident is reported without assignees", async () => {
		const requests: string[] = [];
		const receiver = createPagerDutyReceiver({
			config: CONFIG,
			credentials,
			http: async ({ method }) => {
				requests.push(method);
				return method === "POST"
					? {
							status: 201,
							headers: {},
							body: '{"incident":{"id":"PINC1","status":"triggered"}}',
						}
					: { status: 200, headers: {}, body: '{"incidents":[]}' };
			},
		});
		await receiver.page(request, ctx);
		expect(requests).toEqual(["GET", "POST"]);
	});

	it("reassigns once when the answer to a reassignment was lost", async () => {
		const { pagerduty, receiver } = setup();
		await receiver.page(request, ctx);
		const next = {
			...request,
			step: 2,
			responderId: GRACE,
			previousResponderId: ADA,
			pageRef: "PINC1",
		};
		pagerduty.fault = ({ method }) => (method === "PUT" ? "lost" : undefined);
		await expect(receiver.page(next, ctx)).rejects.toThrow();
		pagerduty.fault = undefined;
		await receiver.page(next, ctx);
		expect(pagerduty.paged()).toHaveLength(2);
	});

	it("opens one more incident to page the same person again", async () => {
		const { pagerduty, receiver } = setup();
		await receiver.page(request, ctx);
		const again = {
			...request,
			idempotencyKey: "cd-escalation-1:2",
			step: 2,
			previousResponderId: ADA,
			pageRef: "PINC1",
		};
		pagerduty.fault = ({ method }) => (method === "POST" ? "lost" : undefined);
		await expect(receiver.page(again, ctx)).rejects.toThrow();
		pagerduty.fault = undefined;
		expect(await receiver.page(again, ctx)).toEqual({
			status: "accepted",
			pageRef: "PINC2",
		});
		expect(pagerduty.paged()).toEqual([
			{ id: ADA, type: "user_reference" },
			{ id: ADA, type: "user_reference" },
		]);
	});

	it("opens a new incident when the earlier one cannot be found", async () => {
		const { pagerduty, receiver } = setup();
		await receiver.page(request, ctx);
		pagerduty.incidents.splice(0, 1, {
			...pagerduty.incidents[0],
			key: "another-account",
		} as (typeof pagerduty.incidents)[number]);
		pagerduty.fault = ({ url }) => (url.includes("PINC1") ? 404 : undefined);
		expect(await receiver.observe({ pageRef: "PINC1" }, ctx)).toEqual({
			deliveries: [],
		});
		expect(
			await receiver.page(
				{
					...request,
					step: 2,
					responderId: GRACE,
					previousResponderId: ADA,
					pageRef: "PINC1",
				},
				ctx,
			),
		).toEqual({ status: "accepted", pageRef: "PINC2" });
	});

	it("reassigns the same incident to the next responder", async () => {
		const { pagerduty, receiver } = setup();
		await receiver.page(request, ctx);
		await receiver.page(
			{ ...request, step: 2, responderId: GRACE, pageRef: "PINC1" },
			ctx,
		);
		expect(pagerduty.incidents).toHaveLength(1);
		expect(pagerduty.incidents[0]?.assignee).toBe(GRACE);
	});

	it("leaves an incident alone once a person answered it", async () => {
		const { pagerduty, receiver } = setup();
		await receiver.page(request, ctx);
		pagerduty.answer("PINC1", "acknowledged", {
			id: ADA,
			type: "user_reference",
		});
		await receiver.page(
			{ ...request, step: 2, responderId: GRACE, pageRef: "PINC1" },
			ctx,
		);
		expect(pagerduty.incidents[0]).toMatchObject({
			status: "acknowledged",
			assignee: ADA,
		});
	});

	it("reopens an incident that automation closed", async () => {
		const { pagerduty, receiver } = setup();
		await receiver.page(request, ctx);
		pagerduty.answer("PINC1", "resolved", {
			id: SERVICE,
			type: "service_reference",
		});
		expect(
			(await receiver.observe({ pageRef: "PINC1" }, ctx)).decision,
		).toBeUndefined();
		await receiver.page(
			{ ...request, step: 2, responderId: GRACE, pageRef: "PINC1" },
			ctx,
		);
		expect(pagerduty.incidents[0]).toMatchObject({
			status: "triggered",
			assignee: GRACE,
		});
	});

	it("rejects a responder PagerDuty will not assign", async () => {
		const { pagerduty, receiver } = setup();
		pagerduty.fault = ({ method }) => (method === "POST" ? 400 : undefined);
		expect(await receiver.page(request, ctx)).toEqual({
			status: "rejected",
			code: "request-refused",
		});
	});

	it("reports the first human decision and every notification separately", async () => {
		const { pagerduty, receiver } = setup();
		await receiver.page(request, ctx);
		expect(await receiver.observe({ pageRef: "PINC1" }, ctx)).toEqual({
			deliveries: [
				{ receiptId: "RLOG1", responderId: ADA, deliveredAtMs: NOW },
			],
		});
		pagerduty.answer("PINC1", "acknowledged", {
			id: ADA,
			type: "user_reference",
		});
		expect(
			(await receiver.observe({ pageRef: "PINC1" }, ctx)).decision,
		).toEqual({
			evidenceId: "RLOG2",
			responderId: ADA,
			decision: "acknowledged",
			answeredAtMs: NOW,
		});
	});

	it.each([
		[401, "pagerduty-unauthorized"],
		[403, "pagerduty-unauthorized"],
		[404, "pagerduty-request-refused"],
		[429, "pagerduty-rate-limited"],
		[503, "pagerduty-unavailable"],
	])("throws on %i so that the page is retried", async (status, code) => {
		const { pagerduty, receiver } = setup();
		pagerduty.fault = () => status;
		await expect(receiver.page(request, ctx)).rejects.toMatchObject({
			code,
			status,
		});
	});

	it("keeps credentials out of its errors", async () => {
		const { pagerduty, receiver } = setup();
		pagerduty.fault = () => "lost";
		const error = await receiver.page(request, ctx).catch((cause) => cause);
		expect(`${error.stack}${JSON.stringify(error)}`).not.toContain(
			"synthetic-key",
		);
	});

	it("sends nothing when the owner store has no token", async () => {
		const pagerduty = fakePagerDuty(() => NOW);
		const receiver = createPagerDutyReceiver({
			config: CONFIG,
			http: pagerduty.http,
			credentials: { resolve: async () => ({}) },
		});
		await expect(receiver.page(request, ctx)).rejects.toMatchObject({
			code: "pagerduty-credential-unavailable",
		});
		expect(pagerduty.requests).toHaveLength(0);
	});
});

describe("readPagerDutyConfig", () => {
	const complete = {
		HOBO_CD_PAGERDUTY_SERVICE_ID: SERVICE,
		HOBO_CD_PAGERDUTY_CREDENTIAL_REF: "owner://PAGERDUTY_TEST",
		HOBO_CD_PAGERDUTY_FROM_REF: "owner://PAGERDUTY_FROM_TEST",
	};
	it("is off without settings and defaults to the US region", () => {
		expect(readPagerDutyConfig({})).toEqual({ ok: true, value: undefined });
		expect(readPagerDutyConfig(complete)).toMatchObject({
			ok: true,
			value: { region: "us" },
		});
	});
	it.each([
		{ HOBO_CD_PAGERDUTY_FROM_REF: "" },
		{ HOBO_CD_PAGERDUTY_CREDENTIAL_REF: "vault://PAGERDUTY_TEST" },
		{ HOBO_CD_PAGERDUTY_CREDENTIAL_REF: "raw-value" },
		{ HOBO_CD_PAGERDUTY_REGION: "apac" },
	])("refuses %o", (change) => {
		expect(readPagerDutyConfig({ ...complete, ...change }).ok).toBe(false);
	});
});
