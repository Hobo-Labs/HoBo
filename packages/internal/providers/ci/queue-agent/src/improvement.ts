import { compareJobHistory, type JobWindow } from "@hobo/ci-agent-core";
import { z } from "zod";
import {
	checkBinding,
	digest,
	type Lease,
	type Proposal,
	type PublicationHost,
	request,
	Target,
} from "./publication.js";

const Scope = Target.extend({
	priorNumber: z.number().int().positive().optional(),
	priorDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	workflow: z.string().min(1),
	job: z.string().min(1),
	problem: z.enum(["queue", "runtime"]),
	healthSignal: z.enum(["H1", "H2", "H3", "H6", "H8", "H11"]).optional(),
});
type Scope = z.infer<typeof Scope>;
export type Improvement = Readonly<
	Scope & {
		action: "ci.issue";
		target: string;
		title: string;
		body: string;
		marker: string;
		intentDigest: string;
	}
>;
export interface ImprovementHost
	extends Pick<
		PublicationHost,
		"fetch" | "readToken" | "writeToken" | "nowMs"
	> {
	current(issue: Improvement): Promise<
		Scope & {
			mode: "observe" | "suggest" | "apply";
			allowIssues: boolean;
			visible: boolean;
			optedOut: boolean;
		}
	>;
	reserveWindow(
		installation: number,
		repository: string,
		operationDigest: string,
	): Promise<boolean>;
}

const prepared = new WeakSet<Improvement>();

export function improvementProposal(
	input: Scope,
	before: JobWindow,
	after: JobWindow,
) {
	const scope = Scope.parse(input);
	const {
		installation,
		appId,
		botId,
		repository,
		visibility,
		workflow,
		job,
		problem,
		policy,
		revision,
		healthSignal,
	} = scope;
	const { cohorts } = compareJobHistory(repository, before, after);
	const [group] = cohorts;
	if (cohorts.length !== 1 || !group || group.uncertainty !== "descriptive")
		return;
	const first = group.baseline;
	const last = group.current;
	const baseline = first[problem];
	const current = last[problem];
	if (
		baseline.p95 === null ||
		current.p95 === null ||
		baseline.p50 === null ||
		current.p50 === null ||
		baseline.count !== first.samples ||
		current.count !== last.samples
	)
		return;
	const key = digest([
		installation,
		repository.toLowerCase(),
		workflow,
		job,
		problem,
	]);
	const target = `github/improvement/${key}`;
	const marker = `<!-- hobo:ci-improvement:${key} -->`;
	if (
		current.p95 < baseline.p95 &&
		current.p50 <= baseline.p50 &&
		last.failures + last.flaky + last.infrastructure + last.cancelled === 0
	)
		return { status: "verify-closure", target, marker } as const;
	if (current.p95 <= baseline.p95 || current.p50 < baseline.p50) return;
	const title = `[HoBo CI] Investigate ${problem} regression · ${key.slice(0, 12)}`;
	const body = [
		`Matched ${problem} latency increased for the same runner, routing and cache cohort.`,
		`Baseline window [${before.startMs}, ${before.endMs}) ms UTC · n=${baseline.count} · p50 ${baseline.p50} ms · p95 ${baseline.p95} ms`,
		`Current window [${after.startMs}, ${after.endMs}) ms UTC · n=${current.count} · p50 ${current.p50} ms · p95 ${current.p95} ms`,
		`[Baseline run](${first.links[0]}) · [Current run](${last.links[0]})`,
		problem === "queue"
			? "Check runner availability and concurrency before changing capacity."
			: "Compare slow steps and cache behavior before changing workflow definitions.",
		"Repeat the comparison with the same window duration and cohort. Restore p95 to baseline or better without increasing failures. Descriptive measurements only.",
		marker,
	].join("\n\n");
	const intentDigest = digest([
		scope.priorNumber ?? 0,
		scope.priorDigest ?? "",
		target,
		appId,
		botId,
		policy,
		visibility,
		revision,
		title,
		body,
		healthSignal ?? "",
	]);
	const issue: Improvement = Object.freeze({
		...scope,
		action: "ci.issue",
		target,
		title,
		body,
		marker,
		intentDigest,
	});
	prepared.add(issue);
	return { status: "proposed", issue, bodyDigest: digest([body]) } as const;
}

const Issue = z.object({
	number: z.number().int().positive(),
	title: z.string(),
	body: z.string().nullable(),
	user: z.object({ type: z.string(), id: z.number().int() }).nullable(),
	state: z.enum(["open", "closed"]),
	locked: z.boolean(),
	pull_request: z.object({}).optional(),
});
type Issue = z.infer<typeof Issue>;
async function history(host: ImprovementHost, p: Improvement) {
	const token = await host.readToken(p.installation);
	let found: Issue | undefined;
	for (let page = 1; page <= 20; page++) {
		const rows = Issue.array().parse(
			await request(
				host,
				p,
				`issues?state=all&per_page=100&page=${page}`,
				token,
				"GET",
			),
		);
		for (const item of rows) {
			if (item.pull_request) continue;
			if (
				p.healthSignal &&
				item.title.startsWith(`[ci-health] ${p.healthSignal}:`)
			)
				throw new Error("defer to deterministic CI health issue");
			if (!item.body?.includes(p.marker) && item.title !== p.title) continue;
			if (found || !item.body?.includes(p.marker) || !owned(p, item))
				throw new Error("ambiguous or owner-managed issue");
			found = item;
		}
		if (rows.length < 100) return found;
	}
	throw new Error("incomplete issue history");
}
function owned(p: Improvement, item: Issue) {
	return (
		item.user?.id === p.botId &&
		item.user.type === "Bot" &&
		item.title === p.title
	);
}

async function check(host: ImprovementHost, p: Improvement) {
	const current = await host.current(p);
	if (
		current.mode !== "suggest" ||
		current.allowIssues !== true ||
		current.optedOut !== false ||
		current.visible !== true ||
		JSON.stringify(Scope.parse(current)) !== JSON.stringify(Scope.parse(p))
	)
		throw new Error("improvement denied by current policy");
}

export function createImprovementPorts(host: ImprovementHost, p: Improvement) {
	if (!prepared.has(p)) throw new Error("improvement not prepared");
	const receipt = (lease: Lease, row: Issue) => ({
		operationDigest: lease.operationDigest,
		proposalDigest: lease.proposalDigest,
		receiptDigest: digest([p.intentDigest, row.number]),
		recordedAt: host.nowMs(),
	});
	return {
		async lookup(input: Proposal, lease: Lease) {
			checkBinding(p, input);
			const row = await history(host, p);
			return row && row.body === p.body ? receipt(lease, row) : undefined;
		},
		async dispatch(input: Proposal, lease: Lease) {
			checkBinding(p, input);
			await check(host, p);
			const row = await history(host, p);
			if (row) {
				if (row.body === p.body) return receipt(lease, row);
				if (
					row.state !== "open" ||
					row.locked ||
					row.number !== p.priorNumber ||
					digest([row.body ?? ""]) !== p.priorDigest
				)
					throw new Error("existing issue requires owner review");
			} else if (p.priorNumber || p.priorDigest)
				throw new Error("prior issue missing");
			if (
				!(await host.reserveWindow(
					p.installation,
					p.repository,
					lease.operationDigest,
				))
			)
				throw new Error("issue window exhausted");
			const token = await host.writeToken(p.installation, "issues");
			await check(host, p);
			const now = host.nowMs();
			if (
				!(
					now > 0 &&
					now <
						Math.min(
							lease.leaseUntil,
							input.decision.expiresAt,
							input.proposal.expiresAt,
						)
				)
			)
				throw new Error("expired improvement");
			const created = Issue.parse(
				await request(
					host,
					p,
					row ? `issues/${row.number}` : "issues",
					token,
					row ? "PATCH" : "POST",
					JSON.stringify(
						row ? { body: p.body } : { title: p.title, body: p.body },
					),
				),
			);
			if (
				(row && created.number !== row.number) ||
				!owned(p, created) ||
				created.body !== p.body ||
				created.state !== "open" ||
				created.pull_request
			)
				throw new Error("unverified issue receipt");
			return receipt(lease, created);
		},
	};
}
