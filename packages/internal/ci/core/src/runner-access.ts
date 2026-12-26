import type {
	RunnerAccessObservation,
	RunnerAccessRequest,
} from "./runner-access-schema.js";

export const RUNNER_ACCESS_MAX_AGE_MS = 15 * 60 * 1000;

export type RunnerAccessPolicy = Readonly<{
	organizationOnly?: boolean;
	group?: "unrestricted" | "effective";
	publicUsers?: boolean;
	publicAccess: "group" | "confirm" | "supported" | "private";
	waitlist?: boolean;
	prepaid?: boolean;
	sizeLimit?: boolean;
	publicEvents?: readonly string[];
	retainPublicRules?: boolean;
	requireWrite?: boolean;
	acceptsLabel?: (label: string) => boolean;
}>;

export type RunnerAccessFacts = Readonly<{
	ownerType?: "user" | "organization";
	observations: readonly RunnerAccessObservation[];
	nowMs: number;
}>;

export type RunnerAccessCheck = Readonly<{
	code: string;
	result: "allowed" | "denied" | "unknown";
	fix: string;
}>;

export function runnerAccessResult(checks: readonly RunnerAccessCheck[]) {
	const blocked = checks.filter((c) => c.result !== "allowed");
	const primary = blocked.find((c) => c.result === "denied") ?? blocked[0];
	return {
		allowed: primary === undefined,
		outcome: primary?.result ?? "allowed",
		checks,
		reasons: blocked.map((c) => c.code),
		detail: primary ? `${primary.code}: ${primary.fix}` : "",
		suggestedFixes: [...new Set(blocked.map((c) => c.fix))],
	};
}

type Check = (code: string, value: boolean | undefined, fix: string) => void;
type Run = NonNullable<RunnerAccessObservation["run"]>;

function writeAccess(permission: Run["actor"]) {
	if (!permission || permission === "unknown") return undefined;
	return ["admin", "maintain", "write", "dependabot"].includes(permission);
}

function checkWriters(check: Check, event: string, run: Run | undefined) {
	check(
		"run.actor",
		writeAccess(run?.actor),
		"Verify the original actor has write access or is Dependabot.",
	);
	check(
		"run.triggering-actor",
		writeAccess(run?.triggeringActor),
		"Verify this attempt's triggering actor has write access or is Dependabot.",
	);
	if (event !== "pull_request") return;
	check(
		"pr.same-repository",
		run?.sameRepository,
		"Use a branch in the base repository.",
	);
	check(
		"pr.history",
		run?.authorsComplete === true && run.authors?.length ? true : undefined,
		"Check all PRs ever opened from the branch and every PR linked to this run.",
	);
	const authors = run?.authors?.map(writeAccess);
	check(
		"pr.authors",
		authors?.includes(false)
			? false
			: authors?.length && !authors.includes(undefined)
				? true
				: undefined,
		"Verify every PR author has write access or is Dependabot. Association alone is insufficient.",
	);
}

function checkGroup(
	check: Check,
	policy: RunnerAccessPolicy,
	observation: RunnerAccessObservation,
	run: Run | undefined,
) {
	const group = observation.runnerGroup;
	if (policy.group) {
		for (const key of ["repositories", "workflows"] as const) {
			const scope = group?.[key];
			const all = policy.group === "unrestricted";
			const allowed =
				scope === undefined
					? undefined
					: scope === "all"
						? true
						: all || scope === "excluded"
							? false
							: key === "workflows" && !run
								? undefined
								: true;
			check(
				`group.${key}`,
				allowed,
				all
					? "Verify that the provider's runner group is unrestricted for " +
							key +
							"."
					: "Verify that the runner group includes the requested " +
							key +
							" scope.",
			);
		}
	}
	if (observation.visibility === "public" && policy.publicAccess === "group") {
		check(
			"group.public",
			group?.allowPublic,
			"Check Allow public repositories on the provider's actual runner group.",
		);
	}
}

export function evaluateRunnerAccess(
	policy: RunnerAccessPolicy,
	job: RunnerAccessRequest,
	facts: RunnerAccessFacts,
) {
	const checks: RunnerAccessCheck[] = [];
	const check: Check = (code, value, fix) =>
		checks.push({
			code,
			result:
				value === true ? "allowed" : value === false ? "denied" : "unknown",
			fix: value === true ? "" : fix,
		});
	const label = job.label.toLowerCase();
	if (policy.acceptsLabel)
		check(
			"provider.label",
			policy.acceptsLabel(label),
			"Use a supported native label for this provider.",
		);
	check("job.fork", !job.fork, "Keep fork jobs on an isolated GitHub runner.");
	const matches = facts.observations.filter(
		(row) =>
			row.provider === job.provider &&
			row.repository.toLowerCase() === job.repository.toLowerCase() &&
			row.label.toLowerCase() === label &&
			row.visibility === job.visibility &&
			(!facts.ownerType || row.ownerType === facts.ownerType),
	);
	const row = matches.length === 1 ? matches[0] : undefined;
	const isPublic = job.visibility === "public";
	if (isPublic && policy.publicAccess === "private")
		check(
			"repository.public",
			false,
			"Choose a provider that accepts public repositories.",
		);
	const eventAllowed = job.event
		? policy.publicEvents?.includes(job.event)
		: undefined;
	if (isPublic && policy.publicEvents && !job.event)
		check("run.event", undefined, "Provide the GitHub event.");
	if (isPublic && eventAllowed !== undefined)
		check(
			"run.event",
			eventAllowed,
			"Route this event to GitHub before enqueueing.",
		);
	check(
		"evidence.scope",
		row ? true : undefined,
		"Supply one observation for this provider, owner/repository, visibility and exact label.",
	);
	if (!row) return runnerAccessResult(checks);
	const age = facts.nowMs - Date.parse(row.observedAt);
	const fresh =
		Number.isFinite(age) && age >= 0 && age < RUNNER_ACCESS_MAX_AGE_MS;
	check(
		"evidence.fresh",
		fresh ? true : undefined,
		"Refresh the observation. HoBo accepts evidence younger than 15 minutes with no future timestamps.",
	);
	if (!fresh) return runnerAccessResult(checks);
	const org = row.ownerType === "organization";
	if (policy.organizationOnly)
		check(
			"repository.owner",
			org,
			"Choose an organization repository or a provider supporting personal accounts.",
		);
	check(
		"provider.installed",
		row.installed,
		"Verify the provider installation on the repository owner.",
	);
	check(
		"repository.selected",
		row.repositorySelected,
		"Verify this exact repository is selected for the provider installation.",
	);
	check(
		"repository.enabled",
		row.enabled,
		"Verify the provider and label are enabled for this repository.",
	);
	if (policy.waitlist && org)
		check(
			"provider.waitlist",
			row.waitlisted === undefined ? undefined : !row.waitlisted,
			"Check that the organization has left the provider waitlist.",
		);
	if (policy.prepaid)
		check(
			"provider.credits",
			row.creditsAvailable,
			"Confirm the prepaid balance is positive.",
		);
	if (policy.sizeLimit)
		check(
			"provider.size",
			row.sizeAvailable,
			"Check the owner's limit and available capacity for this runner size.",
		);
	const run =
		row.run &&
		row.run.runId === job.runId &&
		row.run.attempt === job.attempt &&
		row.run.event === job.event
			? row.run
			: undefined;
	if (org) checkGroup(check, policy, row, run);
	if (
		isPublic &&
		(policy.publicAccess === "confirm" || row.publicAllowed !== undefined)
	)
		check(
			"repository.public",
			row.publicAllowed,
			"Verify the provider permits public jobs for this repository.",
		);
	if (!isPublic && policy.retainPublicRules)
		check(
			"repository.history",
			row.previouslyPublic === undefined ? undefined : true,
			"Check whether the provider has ever seen this repository public.",
		);
	const restricted =
		isPublic || (policy.retainPublicRules && row.previouslyPublic === true);
	if (!isPublic && restricted && policy.publicEvents && !job.event)
		check("run.event", undefined, "Provide the GitHub event.");
	if (!isPublic && restricted && eventAllowed !== undefined)
		check(
			"run.event",
			eventAllowed,
			"Previously public repositories retain public event restrictions. Route this event to GitHub.",
		);
	if (isPublic && policy.publicUsers && row.anyone !== true) {
		check(
			"run.author-listed",
			run?.authorListed,
			"Check the run author's membership in the account's public user list.",
		);
		check(
			"run.starter-listed",
			run?.starterListed,
			"Check that the user who started this attempt is on the public user list.",
		);
	}
	if (restricted && policy.requireWrite && eventAllowed) {
		check(
			"run.scope",
			run ? true : undefined,
			"Supply permission evidence for this event, run ID and attempt.",
		);
		checkWriters(check, job.event, run);
	}
	return runnerAccessResult(checks);
}
