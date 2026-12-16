import { reviewChanges } from "@hobo/ci-agent-core";
import { expect, it, vi } from "vitest";
import {
	createPublicationPorts,
	type Publication,
	type PublicationHost,
	type PullTarget,
	readinessPublication,
	reviewPublications,
} from "../src/publication.js";

const pull: PullTarget = {
	installation: 123,
	appId: 21,
	botId: 22,
	authorId: 23,
	repository: "example/demo",
	number: 1,
	revision: "a".repeat(40),
	baseSha: "b".repeat(40),
	policy: "v1",
	visibility: "private",
};
const lease = {
	leaseUntil: 100,
	operationDigest: "c".repeat(64),
	proposalDigest: "d".repeat(64),
};
function approved(p: Publication) {
	return {
		task: {
			tenant: "123",
			revision: p.revision,
			policy: p.policy,
			target: p.target,
		},
		proposal: {
			action: p.action,
			intentDigest: p.intentDigest,
			expiresAt: 100,
		},
		decision: { decision: "approve", expiresAt: 100 },
	};
}
async function review() {
	const finding = {
		path: "file.ts",
		line: 3,
		category: "tests",
		severity: "medium",
		confidence: 90,
		evidence: "test.skip",
		observed: "skipped",
		expected: "tested",
		impact: "missing coverage",
		fix: "enable test",
	};
	const result = await reviewChanges(
		{
			repository: pull.repository,
			number: 1,
			baseSha: pull.baseSha,
			headSha: pull.revision,
			complete: true,
			files: [{ path: "file.ts", lines: [{ line: 3, text: "test.skip()" }] }],
		},
		{
			async run() {
				return { text: JSON.stringify({ findings: [finding] }) };
			},
		},
		new AbortController().signal,
	);
	const [first] = reviewPublications(pull, result);
	if (!first) throw new Error("missing finding");
	return first;
}
const state = {
	...pull,
	mode: "suggest",
	open: true,
	allowed: new Set(["ci.review", "ci.readiness"] as const),
	optedOut: false,
	cooldown: false,
	visible: true,
	anchorVerified: true,
} as const;
function fixture(p: Publication) {
	const row = {
		id: 456,
		body: p.body,
		user: { type: "Bot", id: 22 },
		path: "file.ts",
		line: 3,
		commit_id: pull.revision,
	};
	const current = vi.fn<PublicationHost["current"]>().mockResolvedValue(state);
	const send = vi
		.fn<typeof fetch>()
		.mockImplementation(async (_url, init) =>
			Response.json(init?.method === "GET" ? [] : row),
		);
	const writeToken = vi.fn(async () => "write");
	const ports = createPublicationPorts(
		{
			nowMs: () => 5,
			current,
			readToken: async () => "read",
			writeToken,
			fetch: send,
		},
		p,
	);
	return { ports, send, writeToken, current, row };
}
it("confirms a lost acknowledgment through a read-only lookup and suppresses replay", async () => {
	const p = await review();
	const { ports, send, row, writeToken } = fixture(p);
	send
		.mockResolvedValueOnce(Response.json([]))
		.mockRejectedValueOnce(new Error("lost"))
		.mockImplementation(async () => Response.json([row]));
	await expect(ports.dispatch(approved(p), lease)).rejects.toThrow("lost");
	expect(writeToken).toHaveBeenCalledWith(123, "pull_requests");
	expect(send.mock.calls[1]?.[0]).toBe(
		"https://api.github.com/repos/example/demo/pulls/1/comments",
	);
	const receipt = await ports.lookup(approved(p), lease);
	expect(receipt).toMatchObject({ operationDigest: lease.operationDigest });
	expect(await ports.dispatch(approved(p), lease)).toEqual(receipt);
	expect(writeToken).toHaveBeenCalledTimes(1);
});
it("withholds credentials when authority, scope or consent does not match", async () => {
	const p = await review();
	const { ports, current, writeToken } = fixture(p);
	for (const change of [
		{ mode: "observe" },
		{ mode: "apply" },
		{ allowed: new Set() },
		{ optedOut: true },
		{ cooldown: true },
		{ anchorVerified: false },
		{ visibility: "public" },
		{ installation: 444 },
		{ authorId: 112 },
	] as const) {
		current.mockResolvedValueOnce({ ...state, ...change });
		await expect(ports.dispatch(approved(p), lease)).rejects.toThrow();
	}
	const bad = approved(p);
	bad.proposal.action = "merge";
	await expect(ports.dispatch(bad, lease)).rejects.toThrow();
	expect(writeToken).not.toHaveBeenCalled();
});
it("fences a late head change and a forged marker", async () => {
	const p = await review();
	const { ports, current, send, row } = fixture(p);
	current
		.mockResolvedValueOnce(state)
		.mockResolvedValueOnce({ ...state, revision: "d".repeat(40) });
	await expect(ports.dispatch(approved(p), lease)).rejects.toThrow("stale");
	send.mockResolvedValueOnce(
		Response.json([{ ...row, user: { id: 987, type: "Bot" } }]),
	);
	await expect(ports.dispatch(approved(p), lease)).rejects.toThrow("ambiguous");
	expect(send.mock.calls.every(([, init]) => init?.method === "GET")).toBe(
		true,
	);
});
it("updates just the existing readiness note", async () => {
	const p = readinessPublication(pull, {
		status: "assessed",
		key: "ci-readiness:example/demo#1",
		headSha: pull.revision,
		remind: true,
		actions: ["obtain-required-review"],
		next: "obtain-required-review",
		queueAgeMs: 100,
		remindersSent: 0,
		unrelated: [],
		generated: [],
		ownership: [],
		overlaps: [],
		dependsOn: [],
	});
	if (!p) throw new Error("no summary");
	const { ports, send, row } = fixture(p);
	send.mockResolvedValueOnce(Response.json([{ ...row, body: p.marker }]));
	await ports.dispatch(approved(p), lease);
	expect(send).toHaveBeenLastCalledWith(
		"https://api.github.com/repos/example/demo/issues/comments/456",
		expect.objectContaining({ method: "PATCH" }),
	);
});
