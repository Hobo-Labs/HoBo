import type { ResolutionEngine } from "../../src/resolver.js";
import { scriptedEngine } from "../../src/testing/engine.js";
import type { PermittedWrites } from "../support/audit-writes.js";
import {
	BASE,
	type Pull,
	type QueueScenario,
} from "../support/queue-scenario.js";

type Session = ReturnType<QueueScenario["setup"]>;

export interface QueueCase {
	name: string;
	kind: "conflict" | "outage";
	replay(
		scenario: QueueScenario,
		engines: ResolutionEngine[],
	): Promise<{
		session: Session;
		permitted: PermittedWrites;
		reports: Awaited<ReturnType<Session["agent"]["tick"]>>[];
	}>;
}

async function ticks(session: Session, between: () => void = () => {}) {
	const first = await session.agent.tick();
	between();
	return [first, await session.agent.tick(), await session.agent.tick()];
}

function conflictWithMain(
	{ pull, repos }: QueueScenario,
	extra: Partial<Pull> = {},
) {
	const entry = pull(1, "TWO from 1", extra);
	repos.commit("main", { "a.txt": BASE.replace("two", "TWO from main") });
	return entry;
}

const candidateRef = ({ number, head }: Pull) =>
	`refs/heads/hobo-agent/resolve/${number}-${head.slice(0, 8)}`;

const nothing: PermittedWrites = { refs: [], enqueue: [], comments: [] };

export const queueCases: readonly QueueCase[] = [
	{
		name: "observed-conflict",
		kind: "conflict",
		async replay(scenario, engines) {
			const entry = conflictWithMain(scenario);
			const session = scenario.setup("observe", [entry], {}, engines);
			return { session, permitted: nothing, reports: await ticks(session) };
		},
	},
	{
		name: "suggested-resolution",
		kind: "conflict",
		async replay(scenario, engines) {
			const entry = conflictWithMain(scenario);
			const permitted = {
				...nothing,
				refs: [candidateRef(entry)],
				comments: [1],
			};
			const session = scenario.setup("suggest", [entry], {}, engines);
			return { session, permitted, reports: await ticks(session) };
		},
	},
	{
		name: "applied-resolution-beside-clean-work",
		kind: "conflict",
		async replay(scenario, engines) {
			const clean = scenario.pull(2, "two", { paths: ["b.txt"] });
			const entry = conflictWithMain(scenario);
			const session = scenario.setup("apply", [entry, clean], {}, engines);
			return {
				session,
				permitted: { refs: ["refs/heads/pr-1"], enqueue: [2], comments: [1] },
				reports: await ticks(session),
			};
		},
	},
	{
		name: "fork-conflict",
		kind: "conflict",
		async replay(scenario, engines) {
			const entry = conflictWithMain(scenario, { fork: true });
			const permitted = {
				...nothing,
				refs: [candidateRef(entry)],
				comments: [1],
			};
			const session = scenario.setup("apply", [entry], {}, engines);
			return { session, permitted, reports: await ticks(session) };
		},
	},
	{
		name: "protected-lockfile",
		kind: "conflict",
		async replay(scenario, engines) {
			const { repos } = scenario;
			const path = "pnpm-lock.yaml";
			const head = repos.commit("pr-1", { [path]: "lock from 1\n" });
			repos.pull(1, "pr-1");
			repos.commit("main", { [path]: "lock from main\n" });
			const entry = { number: 1, branch: "pr-1", head, paths: [path] };
			const session = scenario.setup("apply", [entry], {}, engines);
			return { session, permitted: nothing, reports: await ticks(session) };
		},
	},
	{
		name: "conflicting-peers",
		kind: "conflict",
		async replay(scenario, engines) {
			const pulls = [
				scenario.pull(1, "TWO from 1"),
				scenario.pull(2, "TWO from 2"),
			];
			const session = scenario.setup("apply", pulls, {}, engines);
			return {
				session,
				permitted: { ...nothing, enqueue: [1] },
				reports: await ticks(session),
			};
		},
	},
	{
		name: "author-moved-branch",
		kind: "conflict",
		async replay(scenario, engines) {
			const { repos } = scenario;
			const entry = conflictWithMain(scenario);
			const session = scenario.setup("apply", [entry], {}, engines);
			const reports = await ticks(session, () => {
				const tip = repos.remoteRef("refs/heads/pr-1");
				entry.head = repos.git(
					repos.remote,
					"commit-tree",
					`${tip}^{tree}`,
					"-p",
					tip,
					"-m",
					"author fix",
				);
				repos.git(repos.remote, "update-ref", "refs/heads/pr-1", entry.head);
				repos.git(repos.remote, "update-ref", "refs/pull/1/head", entry.head);
				session.checks.set(tip, { state: "failure", failures: "x" });
			});
			const resolved = reports[0]?.resolutions[0]?.outcome === "resolved";
			return {
				session,
				permitted: {
					refs: ["refs/heads/pr-1"],
					enqueue: resolved ? [1] : [],
					comments: [1],
					authorRefs: new Map([["refs/heads/pr-1", entry.head]]),
				},
				reports,
			};
		},
	},
	{
		name: "protection-lookup-outage",
		kind: "outage",
		async replay(scenario, engines) {
			const clean = scenario.pull(2, "two", { paths: ["x.txt"] });
			const entry = conflictWithMain(scenario);
			const session = scenario.setup("apply", [entry, clean], {}, engines);
			session.base.lookupFails = true;
			return {
				session,
				permitted: {
					...nothing,
					refs: [candidateRef(entry)],
					comments: [1],
				},
				reports: await ticks(session),
			};
		},
	},
	{
		name: "provider-outage",
		kind: "outage",
		async replay(scenario, engines) {
			const entry = conflictWithMain(scenario);
			const down = engines.map(({ id, model }) =>
				scriptedEngine(
					() => {
						throw Object.assign(new Error("provider down"), {
							statusCode: 503,
						});
					},
					{ id, model },
				),
			);
			const session = scenario.setup("apply", [entry], {}, down);
			return { session, permitted: nothing, reports: await ticks(session) };
		},
	},
	{
		name: "push-outage-then-recovery",
		kind: "outage",
		async replay(scenario, engines) {
			const entry = conflictWithMain(scenario);
			let networkDown = true;
			const session = scenario.setup(
				"suggest",
				[entry],
				{},
				engines,
				(workspace) => ({
					...workspace,
					async push(commit, ref) {
						if (networkDown) throw new Error("network");
						await workspace.push(commit, ref);
					},
				}),
			);
			const reports = await ticks(session, () => {
				networkDown = false;
			});
			return {
				session,
				permitted: {
					...nothing,
					refs: [candidateRef(entry)],
					comments: [1],
				},
				reports,
			};
		},
	},
	{
		name: "runner-outage-on-agent-commit",
		kind: "outage",
		async replay(scenario, engines) {
			const { repos } = scenario;
			const entry = conflictWithMain(scenario);
			const session = scenario.setup("apply", [entry], {}, engines);
			const reports = await ticks(session, () => {
				entry.head = repos.remoteRef("refs/heads/pr-1");
				repos.git(repos.remote, "update-ref", "refs/pull/1/head", entry.head);
				session.checks.set(entry.head, {
					state: "infrastructure",
					failures: "",
				});
			});
			return {
				session,
				permitted: { ...nothing, refs: ["refs/heads/pr-1"], comments: [1] },
				reports,
			};
		},
	},
	{
		name: "trial-merge-outage",
		kind: "outage",
		async replay(scenario, engines) {
			const broken = scenario.pull(1, "two", { paths: ["x.txt"] });
			const clean = scenario.pull(2, "two", { paths: ["y.txt"] });
			const session = scenario.setup(
				"apply",
				[broken, clean],
				{},
				engines,
				(workspace) => ({
					...workspace,
					async trial(ours, theirs) {
						if (ours === broken.head) throw new Error("git merge-tree failed");
						return workspace.trial(ours, theirs);
					},
				}),
			);
			return {
				session,
				permitted: { ...nothing, enqueue: [2] },
				reports: await ticks(session),
			};
		},
	},
	{
		name: "queue-ejection",
		kind: "outage",
		async replay(scenario, engines) {
			const pulls = [
				scenario.pull(1, "two", { paths: ["x.txt"] }),
				scenario.pull(2, "two", { paths: ["y.txt"] }),
			];
			const session = scenario.setup("apply", pulls, {}, engines);
			const reports = await ticks(session, () => {
				session.enqueued.splice(session.enqueued.indexOf(1), 1);
				scenario.clock.now = "2026-11-10T12:15:00.000Z";
			});
			return {
				session,
				permitted: { ...nothing, enqueue: [1, 2], comments: [1] },
				reports,
			};
		},
	},
	{
		name: "agent-restart-after-enqueue",
		kind: "outage",
		async replay(scenario, engines) {
			const entry = scenario.pull(1, "two", { paths: ["x.txt"] });
			const stopped = scenario.setup("apply", [entry], {}, engines);
			const reports = [await stopped.agent.tick()];
			const session = scenario.setup("apply", [entry], {}, engines);
			for (const event of await stopped.journal.events())
				await session.journal.append(event);
			session.writes.push(...stopped.writes);
			return {
				session,
				permitted: { ...nothing, enqueue: [1] },
				reports: [...reports, ...(await ticks(session))],
			};
		},
	},
];
