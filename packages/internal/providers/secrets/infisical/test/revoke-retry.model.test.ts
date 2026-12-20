import type { HttpTransport, TransportRequest } from "@hobo/core";
import type { PactDocument } from "@hobo/testing-contract-harness";
import { beforeAll, describe, expect, it } from "vitest";
import {
	createInfisicalClient,
	type InfisicalClient,
	InfisicalError,
	parseInfisicalBinding,
} from "../src/index.js";
import { loadInfisicalPact, pactReplays } from "./support/pact-world.js";

const REVOKE_PATH = "/api/v1/auth/token/revoke";
const OWNER_TOKEN = "fixture-owner-token";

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
const FIRST_CALLS = ["revoke", "signOut"] as const;
type Call = (typeof FIRST_CALLS)[number];

async function endSession(
	runtime: InfisicalClient,
	call: Call,
): Promise<InfisicalError | undefined> {
	if (call === "signOut") {
		const ended = await runtime.signOut();
		return ended.signedOut ? undefined : ended.error;
	}
	try {
		await runtime.revoke();
		return undefined;
	} catch (error) {
		expect(error).toBeInstanceOf(InfisicalError);
		return error instanceof InfisicalError ? error : undefined;
	}
}

function isRevoke(request: Readonly<{ url: string }>): boolean {
	return new URL(request.url).pathname === REVOKE_PATH;
}

function answeringRevokes(
	answers: readonly Unconfirmed[],
	presented: unknown[],
): (inner: HttpTransport) => HttpTransport {
	const pending = [...answers];
	return (inner) => async (request: TransportRequest) => {
		if (!isRevoke(request)) return inner(request);
		presented.push(
			request.body === undefined
				? undefined
				: JSON.parse(request.body).accessToken,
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
	};
}

describe("an Infisical token revoke that the server has not confirmed", () => {
	let apiPact: PactDocument;
	const replays = pactReplays(() => apiPact);

	beforeAll(async () => {
		apiPact = await loadInfisicalPact("InfisicalApi");
	});

	async function revokeUntilConfirmed(
		answers: readonly Unconfirmed[],
		first: Call,
	) {
		const presented: unknown[] = [];
		const replay = replays.open({ wrap: answeringRevokes(answers, presented) });
		const confirmedRevokes = () =>
			replay.world.calls.filter((call) => call.path === REVOKE_PATH).length;
		const runtime = createInfisicalClient({
			binding: parseInfisicalBinding({
				siteUrl: "https://infisical.example.test",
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
			const call =
				FIRST_CALLS[(FIRST_CALLS.indexOf(first) + calls) % 2] ?? first;
			calls++;
			expect(calls).toBeLessThanOrEqual(answers.length + 1);
			if ((await endSession(runtime, call)) === undefined) break;
			expect(confirmedRevokes()).toBe(0);
		}
		const sentBeforeSettled = presented.length;
		expect(await endSession(runtime, "signOut")).toBeUndefined();
		expect(await endSession(runtime, "revoke")).toBeUndefined();
		const settled = {
			presented,
			sentBeforeSettled,
			confirmed: confirmedRevokes(),
		};
		replays.assertHonoured();
		return settled;
	}

	it(`keeps and re-sends the token until a 200, for all ${CASES.length} answer sequences through revoke and signOut`, async () => {
		for (const answers of CASES)
			for (const first of FIRST_CALLS) {
				const label = JSON.stringify([first, answers]);
				const { presented, sentBeforeSettled, confirmed } =
					await revokeUntilConfirmed(answers, first);
				expect(presented, label).toEqual(
					Array(answers.length + 1).fill(OWNER_TOKEN),
				);
				expect(confirmed, label).toBe(1);
				expect(presented, label).toHaveLength(sentBeforeSettled);
			}
	});
});
