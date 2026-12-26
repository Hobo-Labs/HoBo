import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdContext } from "@hobo/cd-core";
import { createEscalations } from "@hobo/cd-core/escalation";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	createPagerDutyReceiver,
	createPagerDutyRotation,
} from "../src/index.js";
import {
	ADA,
	CONFIG,
	credentials,
	fakePagerDuty,
	GRACE,
	POLICY_ID,
} from "./pagerduty.js";

const MINUTE = 60_000;
const INCIDENT = { incidentId: "incident-1", title: "Checkout is failing" };
const POLICY = {
	rotationId: POLICY_ID,
	ackTimeoutMs: 5 * MINUTE,
	maxRounds: 2,
};

let directory: string;
beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-pagerduty-"));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

it("pages, escalates a missed acknowledgement and keeps the human decision after a restart", async () => {
	let now = Date.parse("2026-12-23T12:00:00.000Z");
	const ctx: CdContext = {
		tenant: "acme",
		principal: { kind: "service", id: "cd" },
		now: () => now,
	};
	const pagerduty = fakePagerDuty(ctx.now);
	const deps = { config: CONFIG, credentials, http: pagerduty.http };
	async function host<T>(
		run: (escalations: ReturnType<typeof createEscalations>) => Promise<T>,
	): Promise<T> {
		const store = new SqliteJournal(
			createNodeSqliteDriver({ path: join(directory, "journal.sqlite") }),
			{ clock: { now: () => new Date(now).toISOString() } },
		);
		try {
			return await run(
				createEscalations({
					store,
					rotation: createPagerDutyRotation(deps),
					receiver: createPagerDutyReceiver(deps),
				}),
			);
		} finally {
			store.close();
		}
	}

	await host((escalations) => escalations.open(INCIDENT, POLICY, ctx));
	now += 5 * MINUTE;
	await host((escalations) => escalations.tick(ctx));
	expect(pagerduty.incidents).toHaveLength(1);
	expect(pagerduty.incidents[0]?.assignee).toBe(GRACE);

	pagerduty.answer("PINC1", "acknowledged", {
		id: GRACE,
		type: "user_reference",
	});
	now += MINUTE;
	await host((escalations) => escalations.tick(ctx));
	const sent = pagerduty.requests.length;

	now += 60 * MINUTE;
	const replayed = await host(async (escalations) => {
		await escalations.tick(ctx);
		await escalations.open(INCIDENT, POLICY, ctx);
		return escalations.get(INCIDENT.incidentId, ctx);
	});
	expect(pagerduty.requests).toHaveLength(sent);
	expect(replayed?.answered).toMatchObject({
		responderId: GRACE,
		decision: "acknowledged",
	});
	expect(
		replayed?.pages.map((page) => ({
			responderId: page.attempt.responderId,
			delivered: page.deliveries.map((delivery) => delivery.responderId),
			missed: page.missed !== undefined,
		})),
	).toEqual([
		{ responderId: ADA, delivered: [ADA], missed: true },
		{ responderId: GRACE, delivered: [GRACE], missed: false },
	]);
});
