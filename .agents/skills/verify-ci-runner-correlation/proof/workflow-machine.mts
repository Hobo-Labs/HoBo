import {
	Bool, env, eq, exit, ge, gt, If, Int, ne, print, Solver, unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const repo = Int("repository_default");
	const job = Int("repository_job");
	const local = Int("workflow_default");
	const override = Int("workflow_job");
	const path = Bool("path_matches");
	const mutation = env("CI_MANIFEST_PROOF_MUTATION");
	const inScope = mutation === "ignore-path" ? true : path;
	const workflowDefault = If(inScope, local, 0);
	const workflowJob = If(inScope, override, 0);
	const compiledDefault = If(gt(workflowDefault, 0), workflowDefault, repo);
	const inherited = mutation === "inherit-job" ? job : If(gt(workflowDefault, 0), 0, job);
	const compiledJob = If(gt(workflowJob, 0), workflowJob, inherited);
	const actual = If(gt(compiledJob, 0), compiledJob, compiledDefault);
	const globalChoice = If(eq(job, 0), repo, job);
	const scopedChoice = If(eq(override, 0), If(eq(local, 0), globalChoice, local), override);
	const expected = If(path, scopedChoice, globalChoice);
	const solver = new Solver();
	solver.add(ge(repo, 0), ge(job, 0), ge(local, 0), ge(override, 0), ne(actual, expected));
	const result = await solver.check();
	if (result !== unsat) {
		print("FAIL workflow manifest precedence " + result);
		if (String(result) === "sat") print(await solver.model());
		exit(1);
	}
	print("PASS workflow manifest precedence");
}
