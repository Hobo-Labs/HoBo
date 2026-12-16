import type { JobWindow } from "@hobo/ci-agent-core";
import { expect, it, vi } from "vitest";
import {
	createImprovementPorts,
	type Improvement,
	type ImprovementHost,
	improvementProposal,
} from "../src/improvement.js";

const scope = {
	installation: 1,
	botId: 2,
	appId: 3,
	repository: "example/demo",
	revision: "a".repeat(40),
	policy: "v1",
	visibility: "private",
	workflow: "secret-workflow.yaml",
	job: "sensitive-job",
	problem: "runtime",
	healthSignal: "H1",
} as const;
function batch(startMs: number, durationMs: number): JobWindow {
	return {
		startMs,
		endMs: startMs + 100,
		samples: Array.from({ length: 20 }, (_, i) => ({
			runId: startMs + i + 1,
			attempt: 1,
			startedMs: startMs + i,
			runner: "private-runner",
			route: "internal-network",
			available: true,
			fallback: false,
			cache: "warm",
			conclusion: "success",
			queueMs: 5,
			durationMs,
			costMicros: null,
		})),
	};
}
const lease = {
	operationDigest: "d".repeat(64),
	proposalDigest: "e".repeat(64),
	leaseUntil: 100,
};
function proposal(
	duration = 35,
	prior?: { priorNumber: number; priorDigest: string },
) {
	const result = improvementProposal(
		{ ...scope, ...prior },
		batch(0, 10),
		batch(100, duration),
	);
	if (result?.status !== "proposed") throw new Error("expected proposal");
	return result;
}
function fixture(p: Improvement) {
	const issued = {
		number: 444,
		title: p.title,
		body: p.body,
		user: { id: 2, type: "Bot" },
		state: "open",
		locked: false,
	};
	const current = vi.fn<ImprovementHost["current"]>().mockResolvedValue({
		...p,
		mode: "suggest",
		allowIssues: true,
		visible: true,
		optedOut: false,
	});
	const send = vi
		.fn<typeof fetch>()
		.mockImplementation(async (_url, init) =>
			Response.json(init?.method === "GET" ? [] : issued),
		);
	const reserveWindow = vi.fn(async () => true);
	const ports = createImprovementPorts(
		{
			current,
			nowMs: () => 1,
			reserveWindow,
			readToken: async () => "read",
			writeToken: async () => "write",
			fetch: send,
		},
		p,
	);
	const input = {
		task: {
			tenant: "1",
			policy: p.policy,
			target: p.target,
			revision: p.revision,
		},
		proposal: {
			action: p.action,
			intentDigest: p.intentDigest,
			expiresAt: 100,
		},
		decision: { decision: "approve", expiresAt: 100 },
	};
	return { current, send, reserveWindow, issued, ports, input };
}

it("keeps the fingerprint stable across measurement windows and omits private inputs", () => {
	const { issue } = proposal();
	const next = proposal(45).issue;
	expect(issue.target).toBe(next.target);
	expect(issue.intentDigest).not.toBe(next.intentDigest);
	expect(issue.body).not.toMatch(
		/private-runner|internal-network|sensitive-job|secret-workflow/,
	);
	expect(issue.body).toContain("https://github.com/example/demo/actions/runs/");
	expect(
		improvementProposal(scope, batch(0, 50), batch(100, 10)),
	).toMatchObject({ status: "verify-closure", target: issue.target });
	expect(
		improvementProposal(scope, batch(0, 10), batch(100, 10)),
	).toBeUndefined();
});
it("blocks observation, exhausted quotas and rate limits before mutation", async () => {
	const { ports, input, current, send, reserveWindow } = fixture(
		proposal().issue,
	);
	current.mockResolvedValueOnce({
		...scope,
		mode: "observe",
		allowIssues: true,
		visible: true,
		optedOut: false,
	});
	await expect(ports.dispatch(input, lease)).rejects.toThrow("denied");
	reserveWindow.mockResolvedValueOnce(false);
	await expect(ports.dispatch(input, lease)).rejects.toThrow("exhausted");
	send.mockResolvedValueOnce(new Response(null, { status: 429 }));
	await expect(ports.dispatch(input, lease)).rejects.toThrow("429");
	expect(send.mock.calls.every(([, op]) => op?.method === "GET")).toBe(true);
});
it("reconciles lost creates and respects manually closed and deterministic health issues", async () => {
	const { ports, input, send, issued } = fixture(proposal().issue);
	send
		.mockResolvedValueOnce(Response.json([]))
		.mockRejectedValueOnce(new Error("lost"))
		.mockResolvedValueOnce(Response.json([issued]))
		.mockResolvedValueOnce(Response.json([{ ...issued, state: "closed" }]))
		.mockResolvedValueOnce(
			Response.json([{ ...issued, title: "[ci-health] H1: owned" }]),
		);
	await expect(ports.dispatch(input, lease)).rejects.toThrow("lost");
	const receipt = await ports.lookup(input, lease);
	expect(receipt).toMatchObject({ operationDigest: lease.operationDigest });
	expect(await ports.dispatch(input, lease)).toEqual(receipt);
	await expect(ports.dispatch(input, lease)).rejects.toThrow("deterministic");
	expect(
		send.mock.calls.filter(([, op]) => op?.method === "POST"),
	).toHaveLength(1);
});
it("updates the approved issue only when its last acknowledged body still matches", async () => {
	const original = proposal();
	const next = proposal(55, {
		priorNumber: 444,
		priorDigest: original.bodyDigest,
	});
	const { ports, input, send, issued } = fixture(next.issue);
	const old = { ...issued, body: original.issue.body };
	for (const row of [
		{ ...old, state: "closed" },
		{ ...old, body: `${old.body} owner edit` },
	]) {
		send.mockResolvedValueOnce(Response.json([row]));
		await expect(ports.dispatch(input, lease)).rejects.toThrow("owner review");
	}
	send.mockResolvedValueOnce(Response.json([old]));
	await ports.dispatch(input, lease);
	expect(send).toHaveBeenLastCalledWith(
		"https://api.github.com/repos/example/demo/issues/444",
		expect.objectContaining({ method: "PATCH" }),
	);
});
