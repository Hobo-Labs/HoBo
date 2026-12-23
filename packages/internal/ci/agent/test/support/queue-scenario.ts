import { type CommitChecks, createCiAgent } from "../../src/agent.js";
import type { MergeWorkspace } from "../../src/git-workspace.js";
import { createMemoryJournal } from "../../src/journal.js";
import { observeQueue } from "../../src/planner.js";
import type { ResolutionEngine } from "../../src/resolver.js";
import type { StructuredMerger } from "../../src/structured-merge.js";
import { type PolicyOverrides, testConfig } from "../../src/testing/config.js";
import { takeBoth } from "../../src/testing/engine.js";
import { createRepositories } from "../../src/testing/repository.js";

export const BASE = "one\ntwo\nthree\nfour\nfive\n";

export type Pull = {
	number: number;
	branch: string;
	head: string;
	started?: boolean;
	fork?: boolean;
	paths?: string[];
	base?: string;
};

export type ObservedWrite = Readonly<
	| {
			kind: "push";
			ref: string;
			commit: string;
			fastForward: boolean;
			baseProtected: boolean;
	  }
	| {
			kind: "enqueue";
			number: number;
			commit: string;
			currentHead: string;
			baseProtected: boolean;
			checksProven: boolean;
	  }
	| { kind: "comment"; number: number; body: string }
>;

export function createQueueScenario() {
	const repos = createRepositories();
	repos.seed({ "a.txt": BASE, "b.txt": "b\n" });
	const clock = { now: "2026-11-10T12:00:00.000Z" };

	const refs = () =>
		new Map(
			repos
				.git(
					repos.remote,
					"for-each-ref",
					"--format=%(refname) %(objectname)",
					"refs/heads",
				)
				.split("\n")
				.map((line): [string, string] => {
					const [ref = "", commit = ""] = line.split(" ");
					return [ref, commit];
				}),
		);

	function pull(number: number, text: string, extra: Partial<Pull> = {}): Pull {
		const branch = `pr-${number}`;
		const head = repos.commit(branch, { "a.txt": BASE.replace("two", text) });
		repos.pull(number, branch);
		return { number, branch, head, paths: ["a.txt"], ...extra };
	}

	function setup(
		mode: "observe" | "suggest" | "apply",
		pulls: Pull[],
		overrides: PolicyOverrides = {},
		engines: ResolutionEngine[] = [takeBoth()],
		wrap: (workspace: MergeWorkspace) => MergeWorkspace = (w) => w,
		structured?: StructuredMerger,
	) {
		const journal = createMemoryJournal();
		const comments: { number: number; body: string }[] = [];
		const enqueued: number[] = [];
		const writes: ObservedWrite[] = [];
		const refuseEnqueue = new Set<number>();
		const base = { requiresChecks: true, lookupFails: false };
		const checks = new Map<string, CommitChecks>();
		const workspace = wrap(repos.workspace());
		const baseProtected = () => base.requiresChecks && !base.lookupFails;
		const agent = createCiAgent({
			config: testConfig(mode, overrides),
			queue: {
				baseRequiresChecks: async () => {
					if (base.lookupFails) throw new Error("lookup failed");
					return base.requiresChecks;
				},
				commitChecks: async (sha) =>
					checks.get(sha) ?? { state: "none", failures: "" },
				snapshot: async () =>
					observeQueue({
						repository: "hobo-labs/hobo",
						baseRef: "main",
						baseSha: repos.remoteRef("refs/heads/main"),
						observedAt: clock.now,
						entries: pulls.map((entry, position) => ({
							number: entry.number,
							headSha: entry.head,
							headRef: entry.branch,
							baseRef: entry.base ?? "main",
							position,
							enqueuedAt: "2026-11-10T11:00:00.000Z",
							changedPaths: entry.paths ?? [],
							started:
								(entry.started ?? false) || enqueued.includes(entry.number),
							fork: entry.fork ?? false,
						})),
					}),
			},
			publisher: {
				comment: async (number, body) => {
					comments.push({ number, body });
					writes.push({ kind: "comment", number, body });
				},
				enqueue: async ({ number, headSha }) => {
					if (refuseEnqueue.has(number)) throw new Error("not mergeable");
					enqueued.push(number);
					writes.push({
						kind: "enqueue",
						number,
						commit: headSha,
						currentHead: repos.remoteRef(`refs/pull/${number}/head`),
						baseProtected: baseProtected(),
						checksProven:
							checks.get(headSha)?.state === "success" ||
							!writes.some(
								(write) => write.kind === "push" && write.commit === headSha,
							),
					});
				},
			},
			workspace: {
				...workspace,
				push: async (commit, ref) => {
					const previous = refs().get(ref);
					await workspace.push(commit, ref);
					writes.push({
						kind: "push",
						ref,
						commit,
						fastForward:
							previous === undefined ||
							repos
								.git(repos.remote, "rev-list", commit)
								.split("\n")
								.includes(previous),
						baseProtected: baseProtected(),
					});
				},
			},
			engines,
			structured,
			journal,
			now: () => clock.now,
		});
		const types = async () =>
			(await journal.events()).map((event) => event.type);
		return {
			agent,
			journal,
			comments,
			enqueued,
			writes,
			refuseEnqueue,
			base,
			checks,
			types,
		};
	}

	return {
		repos,
		clock,
		refs,
		branches: () => [...refs().keys()],
		pull,
		setup,
	};
}

export type QueueScenario = ReturnType<typeof createQueueScenario>;
