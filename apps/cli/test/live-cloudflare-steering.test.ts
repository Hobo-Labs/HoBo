import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { dirname } from "node:path";
import { parseRoutingArea } from "@hobo/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
	type Observation,
	runSteeringLane,
	type SteeringLaneEvidence,
	steeringLaneTag,
} from "./support/cloudflare-steering-lane.js";
import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const TOKEN_REF = ownerEntry("CLOUDFLARE_API_TOKEN");
const session = await establishLiveOwnerSession();

const live = {
	accountId: process.env.HOBO_CLOUDFLARE_LIVE_ACCOUNT_ID,
	zoneId: process.env.HOBO_CLOUDFLARE_LIVE_ZONE_ID,
	zoneName: process.env.HOBO_CLOUDFLARE_LIVE_ZONE_NAME,
	originA: process.env.HOBO_CLOUDFLARE_LIVE_ORIGIN_A,
	originB: process.env.HOBO_CLOUDFLARE_LIVE_ORIGIN_B,
	area: process.env.HOBO_CLOUDFLARE_LIVE_AREA,
};
const checkRegions = (
	process.env.HOBO_CLOUDFLARE_LIVE_CHECK_REGIONS ?? "ALL_REGIONS"
).split(",");
const evidencePath =
	process.env.HOBO_CLOUDFLARE_LIVE_EVIDENCE ??
	".hobo/cloudflare-steering/evidence.json";
const ready = session.established && Object.values(live).every(Boolean);

function observe(host: string): Promise<Observation | null> {
	return new Promise((resolve) => {
		const started = performance.now();
		const request = get(
			{ host, path: "/", agent: false, timeout: 10_000 },
			(response) => {
				const elapsedMs = Math.round(performance.now() - started);
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("error", () => resolve(null));
				response.on("end", () =>
					resolve({ body: Buffer.concat(chunks).toString("utf8"), elapsedMs }),
				);
			},
		);
		request.on("timeout", () => request.destroy());
		request.on("error", () => resolve(null));
	});
}

describe.skipIf(!ready)(
	`Cloudflare geography and latency steering live lane (creates and deletes load balancers, pools and a monitor; needs an account with Traffic Steering, ${TOKEN_REF} in the owner's store session: ${OWNER_SESSION_PRECONDITION}; and HOBO_CLOUDFLARE_LIVE_ACCOUNT_ID, _ZONE_ID, _ZONE_NAME, _ORIGIN_A, _ORIGIN_B, _AREA)`,
	() => {
		let evidence: SteeringLaneEvidence;
		let token = "";

		beforeAll(async () => {
			token = await session.resolve(
				TOKEN_REF,
				`cloudflare://accounts/${live.accountId}`,
			);
			expect(token).not.toBe("");
			const run = randomBytes(4).toString("hex");
			process.stderr.write(
				`Cloudflare resources of this run start with ${steeringLaneTag(run)}\n`,
			);
			evidence = await runSteeringLane(
				run,
				{
					accountId: String(live.accountId),
					zoneId: String(live.zoneId),
					zoneName: String(live.zoneName),
					originA: String(live.originA),
					originB: String(live.originB),
					area: parseRoutingArea(live.area, "HOBO_CLOUDFLARE_LIVE_AREA"),
					checkRegions,
				},
				{ apiToken: token, fetchImpl: globalThis.fetch, observe },
			);
			mkdirSync(dirname(evidencePath), { recursive: true });
			writeFileSync(evidencePath, `${JSON.stringify(evidence, null, "\t")}\n`);
		}, 45 * 60_000);

		it("steers every scenario to its expected origin", () => {
			expect(evidence.failure).toBeUndefined();
			expect(evidence.scenarios.map(({ scenario }) => scenario)).toEqual([
				"geography",
				"geography-swapped",
				"geography-failover",
				"latency",
			]);
			expect(evidence.scenarios.filter(({ converged }) => !converged)).toEqual(
				[],
			);
		});

		it("leaves nothing behind and records no secret", () => {
			expect(evidence.cleanup).toEqual({ remaining: [] });
			expect(JSON.stringify(evidence)).not.toContain(token);
		});
	},
);
