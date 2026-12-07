import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("local_work_binding.py") },
	...mutants(proof("local_work_binding.py"), "HOBO_LOCAL_WORK_MUTATION", [
		"snapshot",
		"materialize",
		"bind",
		"digest",
		"approval",
		"handoff",
		"worker",
		"execute",
	]),
]);
