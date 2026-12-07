import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

checkProofs([
	{ proof: proof("decision.py") },
	...mutants(proof("decision.py"), "BUDGET_SIGNAL_PROOF_MUTATION", [
		"type",
		"scope",
		"payload",
		"metadata",
		"incomplete",
		"orphan",
	]),
]);
