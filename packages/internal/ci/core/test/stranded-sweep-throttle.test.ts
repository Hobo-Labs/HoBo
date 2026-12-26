import { describe, expect, it } from "vitest";
import {
	actionsClient,
	type GithubAllowance,
	GithubThrottled,
	READ_ATTEMPTS,
	refusedForGood,
} from "../src/stranded-sweep.js";

const RESET_SECONDS = 1_798_076_300;
const allowanceHeaders = (remaining: number) => ({
	"x-ratelimit-limit": "15000",
	"x-ratelimit-remaining": String(remaining),
	"x-ratelimit-reset": String(RESET_SECONDS),
});
const refusals = {
	spent: () =>
		new Response(
			JSON.stringify({ message: "API rate limit exceeded for installation." }),
			{ status: 403, headers: allowanceHeaders(0) },
		),
	secondary: () =>
		new Response(
			JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
			{
				status: 403,
				headers: { ...allowanceHeaders(900), "retry-after": "60" },
			},
		),
	permission: () =>
		new Response(
			JSON.stringify({ message: "Resource not accessible by integration" }),
			{ status: 403, headers: allowanceHeaders(0) },
		),
};

function clientAnswering(answer: () => Response) {
	const asked: string[] = [];
	const seen: GithubAllowance[] = [];
	const client = actionsClient({
		fetch: async (url) => {
			asked.push(String(url));
			return answer();
		},
		sleep: async () => {},
		apiUrl: "https://api.github.test",
		repository: "acme/app",
		token: "token",
		onAllowance: (allowance) => seen.push(allowance),
	});
	return { asked, seen, client };
}

describe("a read GitHub refuses", () => {
	it("names a spent allowance with its limit and reset, and asks nothing more", async () => {
		const { asked, seen, client } = clientAnswering(refusals.spent);
		const first = await client.get("/actions/runs").catch((error) => error);
		expect(first).toBeInstanceOf(GithubThrottled);
		expect(first.message).toBe(
			`/actions/runs answered 403: the shared GitHub API allowance of 15000 requests an hour is spent until ${new Date(RESET_SECONDS * 1000).toISOString()}`,
		);
		await expect(client.get("/pulls")).rejects.toBe(first);
		expect(asked).toHaveLength(1);
		expect(seen).toEqual([
			{ limit: 15000, remaining: 0, resetAtMs: RESET_SECONDS * 1000 },
		]);
	});

	it("retries a secondary limit within the usual bound and names it", async () => {
		const { asked, client } = clientAnswering(refusals.secondary);
		await expect(client.get("/actions/runs")).rejects.toThrow(
			"/actions/runs answered 403: GitHub's secondary rate limit refused the request, retry after 60",
		);
		expect(asked).toHaveLength(READ_ATTEMPTS);
	});

	it("reports a permission error as one, even on the allowance's last request", async () => {
		const { asked, client } = clientAnswering(refusals.permission);
		const refused = await client.get("/actions/runs").catch((error) => error);
		expect(refused).not.toBeInstanceOf(GithubThrottled);
		expect(refused.message).toBe("/actions/runs answered 403");
		expect(asked).toHaveLength(1);
		expect(await refusedForGood(refusals.permission())).toBe(true);
		expect(await refusedForGood(refusals.spent())).toBe(false);
	});
});
