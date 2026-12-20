import type { PactDocument } from "@hobo/testing-contract-harness";
import { beforeAll, describe, expect, it } from "vitest";
import { createInfisicalClient, parseInfisicalBinding } from "../src/index.js";
import { loadInfisicalPact, pactReplays } from "./support/pact-world.js";

const SITE = "https://infisical.example.test";
const REVOKE_PATH = "/api/v1/auth/token/revoke";
const TOKEN = "fixture-owner-token";

const UNCONFIRMED = [
	401,
	403,
	404,
	429,
	500,
	503,
	"network",
	"timeout",
] as const;
type Unconfirmed = (typeof UNCONFIRMED)[number];

function sequences(length: number): Unconfirmed[][] {
	if (length === 0) return [[]];
	return sequences(length - 1).flatMap((prefix) =>
		UNCONFIRMED.map((answer) => [...prefix, answer]),
	);
}

const CASES = [0, 1, 2, 3].flatMap(sequences);

let apiPact: PactDocument;
const replays = pactReplays(() => apiPact);

beforeAll(async () => {
	apiPact = await loadInfisicalPact("InfisicalApi");
});

async function revokeUntilConfirmed(answers: readonly Unconfirmed[]) {
	const pending = [...answers];
	const presented: unknown[] = [];
	const replay = replays.open({
		wrap: (inner) => async (request) => {
			if (new URL(request.url).pathname !== REVOKE_PATH) return inner(request);
			presented.push(
				request.body === undefined
					? undefined
					: JSON.parse(String(request.body)).accessToken,
			);
			const answer = pending.shift();
			if (answer === undefined) return inner(request);
			if (answer === "network") throw new TypeError("fetch failed");
			if (answer === "timeout")
				throw new DOMException("The operation timed out.", "TimeoutError");
			return {
				status: answer,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ statusCode: answer, message: "refused" }),
			};
		},
	});
	const revoked = () =>
		replay.world.calls
			.filter((call) => call.path === REVOKE_PATH)
			.map((call) => call.body);
	const runtime = createInfisicalClient({
		binding: parseInfisicalBinding({
			siteUrl: SITE,
			projectId: "proj-1",
			environment: "prod",
			secretPath: "/hobo-ci-relay",
		}),
		auth: {
			method: "universal-auth",
			clientId: "owner-client",
			clientSecret: "fixture-client-secret",
		},
		fetch: replay.fetch,
		now: () => 1_000_000,
		sleep: async () => undefined,
		retry: { attempts: 1 },
	});
	await runtime.signIn();
	let calls = 0;
	for (;;) {
		calls++;
		expect(calls).toBeLessThanOrEqual(answers.length + 1);
		try {
			await runtime.revoke();
			break;
		} catch {
			expect(revoked()).toEqual([]);
		}
	}
	const sentBeforeSettled = presented.length;
	await runtime.revoke();
	const settled = revoked();
	replays.assertHonoured();
	return { presented, sentBeforeSettled, settled };
}

describe("an Infisical token revoke that the server has not confirmed", () => {
	it(`keeps and re-sends the token until a 200, for all ${CASES.length} answer sequences`, async () => {
		for (const answers of CASES) {
			const { presented, sentBeforeSettled, settled } =
				await revokeUntilConfirmed(answers);
			expect(presented, JSON.stringify(answers)).toEqual(
				Array(answers.length + 1).fill(TOKEN),
			);
			expect(settled, JSON.stringify(answers)).toEqual([
				{ accessToken: TOKEN },
			]);
			expect(presented, JSON.stringify(answers)).toHaveLength(
				sentBeforeSettled,
			);
		}
	});
});
