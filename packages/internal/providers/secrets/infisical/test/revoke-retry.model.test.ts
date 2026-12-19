import { describe, expect, it } from "vitest";
import {
	createInfisicalClient,
	type InfisicalClient,
	InfisicalError,
	oidcAuth,
	parseInfisicalBinding,
} from "../src/index.js";
import { createFakeInfisical, fakeJwt } from "./support/fake-infisical.js";

const IDENTITY = "11111111-2222-4333-8444-555555555555";
const JWT = fakeJwt("owner:acme:project:hobo-ci:environment:production");
const SITE = "https://infisical.fake.invalid";
const REVOKE_PATH = "/api/v1/auth/token/revoke";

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

async function revokeUntilConfirmed(
	answers: readonly Unconfirmed[],
	first: Call,
) {
	const fake = createFakeInfisical();
	fake.identities.push({
		kind: "oidc",
		identityId: IDENTITY,
		jwt: JWT,
		access: "read",
	});
	const pending = [...answers];
	const presented: unknown[] = [];
	const send: typeof fetch = async (resource, init) => {
		const url = new URL(String(resource));
		const body =
			init?.body === undefined ? undefined : JSON.parse(String(init.body));
		if (url.pathname === REVOKE_PATH) {
			presented.push(body?.accessToken);
			const answer = pending.shift();
			if (answer === "network") throw new TypeError("fetch failed");
			if (answer === "timeout")
				throw new DOMException("The operation timed out.", "TimeoutError");
			if (answer !== undefined)
				return Response.json(
					{ statusCode: answer, message: "refused" },
					{ status: answer },
				);
		}
		const headers: Record<string, string> = {};
		new Headers(init?.headers).forEach((value, name) => {
			headers[name] = value;
		});
		const answer = fake.handle({
			method: init?.method ?? "GET",
			path: `${url.pathname}${url.search}`,
			headers,
			body,
		});
		return new Response(
			answer.body === undefined ? null : JSON.stringify(answer.body),
			{
				status: answer.status,
				headers: answer.headers,
			},
		);
	};
	const runtime = createInfisicalClient({
		binding: parseInfisicalBinding({
			siteUrl: SITE,
			projectId: "proj-1",
			environment: "prod",
			secretPath: "/hobo-ci-relay",
		}),
		auth: oidcAuth({ identityId: IDENTITY, jwt: async () => JWT }),
		fetch: send,
		now: () => 1_000_000,
		sleep: async () => undefined,
		retry: { attempts: 1 },
	});
	await runtime.signIn();
	const [token] = fake.issuedTokens;
	let calls = 0;
	for (;;) {
		const call = FIRST_CALLS[(FIRST_CALLS.indexOf(first) + calls) % 2] ?? first;
		calls++;
		expect(calls).toBeLessThanOrEqual(answers.length + 1);
		if ((await endSession(runtime, call)) === undefined) break;
		expect(fake.revokedTokens).toEqual([]);
	}
	const sentBeforeSettled = presented.length;
	expect(await endSession(runtime, "signOut")).toBeUndefined();
	expect(await endSession(runtime, "revoke")).toBeUndefined();
	return { token, presented, sentBeforeSettled, fake };
}

describe("an Infisical token revoke that the server has not confirmed", () => {
	it(`keeps and re-sends the token until a 200, for all ${CASES.length} answer sequences through revoke and signOut`, async () => {
		for (const answers of CASES)
			for (const first of FIRST_CALLS) {
				const { token, presented, sentBeforeSettled, fake } =
					await revokeUntilConfirmed(answers, first);
				expect(presented, JSON.stringify([first, answers])).toEqual(
					Array(answers.length + 1).fill(token),
				);
				expect(fake.revokedTokens, JSON.stringify([first, answers])).toEqual([
					token,
				]);
				expect(presented, JSON.stringify([first, answers])).toHaveLength(
					sentBeforeSettled,
				);
			}
	});
});
