import { randomUUID } from "node:crypto";
import { VERCEL_DEPLOY_ENTRIES } from "@hobo/ci-cli";
import { describe, expect, it } from "vitest";
import {
	runCloudflareHelloBindle,
	runVercelHelloBindle,
} from "./support/hello-bindle-lane.js";
import {
	establishLiveOwnerSession,
	OWNER_SESSION_PRECONDITION,
	ownerEntry,
} from "./support/live-owner-session.js";

const accountId = process.env.HOBO_HELLO_LIVE_CLOUDFLARE_ACCOUNT_ID;
const teamId = process.env.HOBO_HELLO_LIVE_VERCEL_TEAM_ID;
const CLOUDFLARE_TOKEN = ownerEntry("CLOUDFLARE_API_TOKEN");
const VERCEL_TOKEN = ownerEntry(VERCEL_DEPLOY_ENTRIES.token);
const LANE_TIMEOUT_MS = 480_000;

const session =
	accountId || teamId ? await establishLiveOwnerSession() : undefined;

async function credential(ref: string, scope: string): Promise<string> {
	expect(session?.established, OWNER_SESSION_PRECONDITION).toBe(true);
	const token = await session?.resolve(ref, scope);
	if (!token) throw new Error(`${ref} is not in the owner's store`);
	return token;
}

describe("hello-bindle live lanes (deploy, verify and delete)", () => {
	it.skipIf(!accountId)(
		`serves hello-bindle from a Cloudflare Worker (needs ${CLOUDFLARE_TOKEN} in the owner's store session and HOBO_HELLO_LIVE_CLOUDFLARE_ACCOUNT_ID)`,
		async () => {
			await runCloudflareHelloBindle({
				token: await credential(
					CLOUDFLARE_TOKEN,
					`cloudflare://accounts/${accountId}`,
				),
				accountId: String(accountId),
				runId: randomUUID().slice(0, 8),
			});
		},
		LANE_TIMEOUT_MS,
	);

	it.skipIf(!teamId)(
		`builds hello-bindle as a Vercel preview (needs ${VERCEL_TOKEN} in the owner's store session and HOBO_HELLO_LIVE_VERCEL_TEAM_ID)`,
		async () => {
			await runVercelHelloBindle({
				token: await credential(VERCEL_TOKEN, `vercel://teams/${teamId}`),
				teamId: String(teamId),
				runId: randomUUID().slice(0, 8),
			});
		},
		LANE_TIMEOUT_MS,
	);
});
