import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("local.py") },
	...mutants(proof("local.py"), "YARD_LOCAL_PROOF_MUTATION", [
		"authority",
		"binding",
		"policy",
		"obligations",
		"evidence",
		"zero",
		"identities",
		"authorities",
		"context",
		"final_context",
		"generation",
	]),
	{ proof: proof("local_runtime.py") },
	...mutants(proof("local_runtime.py"), "HOBO_LOCAL_RUNTIME_MUTATION", [
		"derived",
		"declared",
		"derived_during",
		"declared_during",
		"approval",
		"derived_handoff",
		"declared_handoff",
		"mapping",
	]),
]);
