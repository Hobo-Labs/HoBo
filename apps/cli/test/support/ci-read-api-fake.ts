import { create, toJson, toJsonString } from "@bufbuild/protobuf";
import type { CredentialResolver } from "@hobo/cd-core";
import {
	type InsightStore,
	type Lease,
	type MinutesReader,
	type RouteJournal,
	RunnerRouteEventSchema,
	SnapshotSchema,
} from "@hobo/ci-core";
import {
	type InsightRun,
	runnerTimes,
	workflowTimes,
} from "@hobo/ci-core/insights";
import { signalBreakdown } from "@hobo/ci-core/insights/breakdown";
import type { MinuteRate } from "@hobo/ci-core/insights/usage";
import { createReadApi, READ_API_SCOPE } from "@hobo/ci-gh-actions/read-api";
import { InMemoryRunnerOrderSource } from "@hobo/ci-gh-actions/runner-order-testing";
import { jobTimes, usageReport } from "@hobo/ci-gh-actions/runner-usage";

export const FAKE_RELAY_ORIGIN = "https://relay.example.test";
export const FAKE_RELAY_TOKEN = "hobo_ci_test_token";
export const FAKE_OWNER_STORE = {
	HOBO_CI_ACCOUNT_TOKEN: FAKE_RELAY_TOKEN,
} satisfies Readonly<Record<string, string>>;

export function fakeOwnerCredentials(
	entries: Readonly<Record<string, string>> = FAKE_OWNER_STORE,
): (cwd: string) => CredentialResolver {
	return () => ({
		resolve: async (ref) => {
			const value = ref.startsWith("owner://")
				? entries[ref.slice("owner://".length)]
				: undefined;
			if (value === undefined)
				throw new Error(`${ref} is not in the owner's store`);
			return { token: value };
		},
	});
}
export const FAKE_GITHUB_RATE: MinuteRate = {
	usdPerMinute: 0.006,
	source:
		"https://docs.github.com/en/billing/concepts/product-billing/github-actions",
	readOn: "2026-11-17",
};

const DAY_MS = 86_400_000;
const PREFIX = "/ci/accounts/self";

export type FakeReadApi = Readonly<{
	accountId: string;
	repositories: readonly Readonly<{ name: string; public: boolean }>[];
	journal: RouteJournal | undefined;
	insights: InsightStore | undefined;
	minutes: MinutesReader | undefined;
	leases?: readonly Lease[];
	nowMs: () => number;
	asked: string[];
}>;

function json(status: number, body: string): Response {
	return new Response(body, {
		status,
		headers: { "content-type": "application/json" },
	});
}

function notStored(store: string, command: string): Response {
	return json(
		404,
		JSON.stringify({
			error: `not stored here: this relay keeps no ${store}; read GitHub with \`${command}\``,
			code: "not-stored-here",
			command,
		}),
	);
}

async function storedRuns(
	api: FakeReadApi,
	store: InsightStore,
	repository: string | null,
	sinceMs: number,
): Promise<readonly InsightRun[]> {
	const names =
		repository === null
			? api.repositories.map((entry) => entry.name)
			: [repository];
	const runs: InsightRun[] = [];
	for (const name of names)
		runs.push(
			...(await store.runs({ repository: name, sinceMs, limit: 1000 })),
		);
	return runs.sort((left, right) => right.createdAtMs - left.createdAtMs);
}

export function fakeReadApiFetch(api: FakeReadApi): typeof fetch {
	return async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		api.asked.push(`${url.pathname}${url.search}`);
		if (url.origin !== FAKE_RELAY_ORIGIN)
			throw new TypeError("fetch failed: no such host");
		if (request.headers.get("authorization") !== `Bearer ${FAKE_RELAY_TOKEN}`)
			return json(
				401,
				JSON.stringify({
					error: "account authentication required",
					code: "unauthenticated",
				}),
			);
		if (url.pathname.startsWith(`${PREFIX}/runs/`)) {
			const answer = await createReadApi({
				authenticate: () => ({
					accountId: api.accountId,
					installationIds: [],
					scopes: [READ_API_SCOPE],
				}),
				repositories: async () => api.repositories,
				order: new InMemoryRunnerOrderSource(),
				journal: api.journal,
				machines: undefined,
				insights: api.insights,
				minutes: api.minutes,
				githubRate: FAKE_GITHUB_RATE,
				nowMs: api.nowMs,
			})(request);
			if (answer) return answer;
		}
		if (url.pathname === `${PREFIX}/leases` && api.leases)
			return json(
				200,
				toJsonString(
					SnapshotSchema,
					create(SnapshotSchema, { leases: [...api.leases] }),
				),
			);
		const params = url.searchParams;
		const repository = params.get("repository");
		if (
			repository !== null &&
			!api.repositories.some(
				(entry) => entry.name.toLowerCase() === repository.toLowerCase(),
			)
		)
			return json(
				404,
				JSON.stringify({
					error:
						"repository not connected to this account through a GitHub installation the token is bound to",
					code: "not-found",
				}),
			);
		const since = params.get("since");
		const nowMs = api.nowMs();
		const path = url.pathname.slice(PREFIX.length);
		if (path === "/routes") {
			if (!api.journal) return notStored("route journal", "hobo ci route");
			const limit = Number(params.get("limit") ?? 50);
			const offset = Number(params.get("cursor") ?? 0);
			const events = await api.journal.decisions({
				accountId: api.accountId,
				repository: repository ?? undefined,
				sinceMs: since === null ? nowMs - 90 * DAY_MS : Number(since),
				limit: offset + limit + 1,
			});
			const rows = events.slice(offset, offset + limit);
			return json(
				200,
				JSON.stringify({
					routes: rows.map((event) => toJson(RunnerRouteEventSchema, event)),
					...(events.length > offset + limit
						? { next: String(offset + limit) }
						: undefined),
				}),
			);
		}
		if (path === "/usage" || path === "/job-times" || path === "/signals") {
			const command =
				path === "/signals"
					? "hobo ci signals"
					: path === "/usage"
						? "hobo ci usage --source github"
						: "hobo ci performance --source github";
			if (!api.insights) return notStored("run history", command);
			const sinceMs = since === null ? nowMs - 30 * DAY_MS : Number(since);
			const runs = await storedRuns(api, api.insights, repository, sinceMs);
			const head = { sinceMs, runs: runs.length };
			if (path === "/signals") {
				const breakdown = signalBreakdown(runs);
				return json(
					200,
					JSON.stringify({
						...head,
						signals: breakdown.signals,
						by: breakdown.by,
						trend: breakdown.trend,
					}),
				);
			}
			if (path === "/job-times")
				return json(
					200,
					JSON.stringify({
						...head,
						workflows: workflowTimes(runs),
						jobs: jobTimes(runs),
						runners: runnerTimes(runs, { nowMs }),
					}),
				);
			const owners = new Set(
				api.repositories.map((entry) => entry.name.split("/")[0] ?? ""),
			);
			const owner = owners.size === 1 ? [...owners][0] : undefined;
			const included =
				owner === undefined ? undefined : await api.minutes?.usage(owner);
			return json(
				200,
				JSON.stringify({
					...head,
					...usageReport(runs, {
						githubRate: FAKE_GITHUB_RATE,
						included,
						publicRepositories: new Set(
							api.repositories
								.filter((entry) => entry.public)
								.map((entry) => entry.name),
						),
					}),
				}),
			);
		}
		return json(
			404,
			JSON.stringify({ error: "no such path", code: "not-found" }),
		);
	};
}
