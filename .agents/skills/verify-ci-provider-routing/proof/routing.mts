import assert from "node:assert/strict";
import {
	And,
	Bool,
	BoolVal,
	If,
	Implies,
	Int,
	Not,
	Or,
	Solver,
	ne,
	env,
	eq,
	exit,
	le,
	lt,
	print,
	sat,
	unsat,
	type Term,
	type Value,
} from "../../../../scripts/checks/smt.mts";
import { selectProvider } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-routing.ts";
import {
	buildRunnerIntegration,
	RUNNER_INTEGRATION_PROVIDERS,
	type RunnerIntegrationProvider,
} from "../../../../packages/internal/providers/ci/gh-actions/src/runner-integrations.ts";

async function prove(name: string, premises: Value[], claim: Value) {
	const witness = new Solver();
	witness.add(...premises);
	assert.equal(await witness.check(), sat, name + " premises must be feasible");
	const solver = new Solver();
	solver.add(...premises, Not(claim));
	const result = await solver.check();
	if (result !== unsat) {
		print("FAIL " + name + ": " + result);
		if (result === sat) print(await solver.model());
		exit(1);
	}
	print("PASS " + name);
}

function truthTable(
	dimensions: readonly Term[],
	sample: (positive: ReadonlySet<string>) => boolean,
) {
	const enabled = new Set<string>();
	function branch(index: number): Term {
		const bit = dimensions[index];
		if (!bit) return BoolVal(sample(enabled));
		const no = branch(index + 1);
		enabled.add(bit.smt);
		const yes = branch(index + 1);
		enabled.delete(bit.smt);
		return yes.smt === no.smt ? yes : If(bit, yes, no);
	}
	return branch(0);
}

const privateOnly = new Set(["berrybox", "heaven"]);
const organizationOnly = new Set([
	"blacksmith",
	"depot",
	"starsling",
	"monkci",
	"latchkey",
	"berrybox",
	"lizard",
	"flamewill",
	"homemade",
	"tuist",
]);
async function checkProvider(key: RunnerIntegrationProvider) {
	const flags = [
		"enabled",
		"bound",
		"selectedRepo",
		"ownerMatch",
		"providerMatch",
		"organization",
		"privateRepo",
		"optIn",
		"primary",
		"architecture",
		"labelMatch",
	];
	if (key === "jog")
		flags.push("fresh", "credit", "writer", "group", "size", "attempt");
	if (key === "lizard") flags.push("personalApp");
	if (key === "boat") flags.push("restricted", "author", "starter");
	const base = buildRunnerIntegration(key);
	const label = base.runsOn[0];
	assert(label);
	const arm = key === "flamewill";
	let samples = 0;
	const implementation = truthTable(
		flags.map((name) => Bool(name)),
		(set) => {
			samples++;
			const yes = (name: string) => set.has(name);
			const settings = {
				integrations: [
					{
						...base,
						enabled: yes("enabled"),
						organization: yes("ownerMatch") ? "ORG" : "other",
					},
				],
				disconnected: [],
				routing: [
					{
						id: yes("bound") ? base.id : "missing",
						priority: 1,
						repositoryIds: [yes("selectedRepo") ? 10 : 11],
						publicRepositories: yes("optIn"),
						lizardPersonal: yes("personalApp"),
						primaryLabels: yes("primary"),
						boatUsers: yes("restricted") ? ["allowed"] : [],
						additionalLabels: [],
						...(key === "jog"
							? {
									repositoryAccess: [
										{
											provider: key,
											label,
											repository: "org/repo",
											visibility: yes("privateRepo")
												? ("private" as const)
												: ("public" as const),
											ownerType: yes("organization")
												? ("organization" as const)
												: ("user" as const),
											observedAt: yes("fresh")
												? "2026-12-25T00:00:00Z"
												: "2026-12-24T23:45:00Z",
											installed: true,
											enabled: true,
											repositorySelected: true,
											previouslyPublic: false,
											waitlisted: false,
											creditsAvailable: yes("credit"),
											sizeAvailable: true,
											runnerGroup: {
												repositories: "all" as const,
												workflows: "all" as const,
												allowPublic: yes("group"),
											},
											run: {
												runId: "71",
												event: "push",
												attempt: yes("attempt") ? 1 : 2,
												actor: yes("writer")
													? ("write" as const)
													: ("read" as const),
												triggeringActor: "admin" as const,
											},
										},
									],
								}
							: {}),
					},
				],
			};
			const platform =
				yes("architecture") === arm ? "linux-arm64" : "linux-x64";
			const result = selectProvider(
				settings,
				{
					id: 71,
					event: "push",
					run_attempt: 1,
					repository: {
						id: 10,
						private: yes("privateRepo"),
						owner: { type: yes("organization") ? "Organization" : "User" },
					},
					actor: { login: yes("author") ? "ALLOWED" : "denied" },
					triggering_actor: { login: yes("starter") ? "allowed" : "denied" },
				},
				"org/repo",
				new URLSearchParams({
					provider: yes("providerMatch") ? key : "other",
					platform,
					label: yes("labelMatch") ? label : "other",
				}),
				[],
				{
					nowMs: Date.parse("2026-12-25T00:00:00Z"),
					...(key === "jog" ? { machine: { vcpus: yes("size") ? 2 : 4 } } : {}),
				},
			);
			if (result)
				assert.deepEqual(result, {
					provider: key,
					platform,
					runner:
						key === "runs-on" ? "runs-on=71/runner=" + label.slice(8) : label,
				});
			return !!result;
		},
	);
	const authorized = And(
		Bool("enabled"),
		Bool("bound"),
		Bool("selectedRepo"),
		Bool("ownerMatch"),
		Bool("providerMatch"),
		Bool("primary"),
		Bool("architecture"),
		Bool("labelMatch"),
		Or(
			key !== "jog",
			And(
				Bool("fresh"),
				Bool("credit"),
				Bool("size"),
				Or(
					Bool("privateRepo"),
					And(
						Bool("writer"),
						Bool("attempt"),
						Or(Not(Bool("organization")), Bool("group")),
					),
				),
			),
		),
		Or(
			!organizationOnly.has(key),
			Bool("organization"),
			And(key === "lizard", Bool("personalApp")),
		),
		Or(
			Bool("privateRepo"),
			And(
				!privateOnly.has(key),
				Bool("optIn"),
				Or(
					key !== "boat",
					Not(Bool("restricted")),
					And(Bool("author"), Bool("starter")),
				),
			),
		),
	);
	const reachable = new Solver();
	reachable.add(implementation);
	assert.equal(await reachable.check(), sat, key + " must be routable");
	await prove(
		key + " exact grants over " + samples + " inputs",
		[],
		eq(implementation, authorized),
	);
}

function precedes(p: Term, id: Term, q: Term, other: Term) {
	return Or(lt(p, q), And(eq(p, q), le(id, other)));
}
export default async function proof() {
	const mutation = env("PROVIDER_MUTATION") ?? "none";
	const has = Bool("found"),
		can = Bool("eligible"),
		prior = Bool("someEligible");
	const p = Int("selectedPriority"),
		i = Int("selectedId"),
		q = Int("nextPriority"),
		j = Int("nextId");
	const a = Int("witnessPriority"),
		b = Int("witnessId");
	const best = Bool("selectedFromEligiblePrefix");
	const wins =
		mutation === "last"
			? can
			: And(Not(has), mutation === "unfiltered" ? true : can);
	const selected = Or(has, wins);
	const newP = If(wins, q, p),
		newId = If(wins, j, i);
	const sorted = mutation === "ignore-tie" ? le(p, q) : precedes(p, i, q, j);
	const invariant = [eq(has, prior), Implies(has, And(best, sorted))];
	await prove(
		"first candidate after empty prefix",
		[Not(has), Not(prior)],
		And(eq(selected, can), Implies(selected, And(eq(newP, q), eq(newId, j)))),
	);
	await prove(
		"sound and complete extension",
		invariant,
		And(eq(selected, Or(prior, can)), Implies(selected, If(wins, can, best))),
	);
	await prove(
		"minimal against previous eligible witness",
		[...invariant, has, precedes(p, i, a, b)],
		precedes(newP, newId, a, b),
	);
	await prove(
		"minimal against new eligible witness",
		[...invariant, can],
		precedes(newP, newId, q, j),
	);
	await prove(
		"order preserved across successive candidates",
		[precedes(p, i, q, j), precedes(q, j, a, b)],
		precedes(p, i, a, b),
	);
	const account = Int("account"),
		session = Int("session"),
		read = Int("readVersion"),
		prepared = Int("preparedVersion"),
		current = Int("currentVersion");
	const accepted = And(
		mutation === "switch" ? true : eq(session, account),
		eq(read, prepared),
		mutation === "blind" ? true : eq(prepared, current),
	);
	await prove(
		"commit belongs to reader and current revision",
		[accepted],
		And(eq(account, session), eq(read, current)),
	);
	await prove(
		"at most one writer advances a revision",
		[eq(read, prepared), ne(current, read)],
		Not(accepted),
	);
	assert.equal(new Set(RUNNER_INTEGRATION_PROVIDERS).size, 24);
	assert.equal(RUNNER_INTEGRATION_PROVIDERS.length, 24);
	for (const provider of RUNNER_INTEGRATION_PROVIDERS)
		await checkProvider(provider);
}
